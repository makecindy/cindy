import Database from 'better-sqlite3';
import path from 'node:path';
import { normalizeWorkingDirForStorage } from '../../../shared/workingDir.js';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Maker } from '@cindy/maker-core';

const h = vi.hoisted(() => ({
  broadcastRemoteResourceChanged: vi.fn(),
  db: null as ReturnType<typeof drizzle> | null,
  tx: null as null | ((name: string, args: unknown) => Promise<unknown>),
}));

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/cindy-bot-lifecycle-test' },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn() },
}));

vi.mock('../../localDb/client/current.js', () => {
  const client = {
    get drizzle() { return h.db; },
    get tx() { return h.tx; },
  };
  return { getDbClient: () => client };
});

vi.mock('../../localDb/ipc/sessions.js', () => ({
  deleteBotProfileAndDetachSessionsInDb: vi.fn(),
}));

vi.mock('../botRemoteResourceInvalidation.js', () => ({
  broadcastBotRemoteResourceChanged: h.broadcastRemoteResourceChanged,
}));

vi.mock('../botProfileFolder.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../botProfileFolder.js')>(),
  removeBotProfileFolder: vi.fn(),
}));

import { createBotLifecycleService } from '../botLifecycleService.js';
import { removeBotProfileFolder } from '../botProfileFolder.js';
import { hydrateBotProfileRuntime } from '../botProfileRuntime.js';
import { requestWorkspaceMove, workspaceMoveStatus } from '../../workspace-migration/service.js';
import * as workspaceMoves from '../../workspace-migration/service.js';
import * as botProjectMemory from '../botProjectMemory.js';
import { teammateWorkspaceDir } from '../botProjectMemory.js';
import * as appSessionState from '../../appSessionState.js';
import { ownerScopedUserDataPath } from '../../appSessionState.js';
import * as projectCreation from '../../projectCreation.js';
import { getDbClient } from '../../localDb/client/current.js';
import { normalizeRecentWorkdirPath } from '../../localDb/ipc/recentWorkdirsCore.js';
import { tx as runWorkerTx } from '../../localDb/worker/opHandlers/tx.js';
import { createHostCompanionRemoval } from '../../../../../host/src/agent/companion-removal.js';

function createDatabase(): Database.Database {
  const sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      status TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      user_send_at INTEGER,
      working_dir TEXT,
      project_dir TEXT,
      worktree_path TEXT,
      remote_host_id TEXT
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      content TEXT NOT NULL,
      client_id TEXT, role TEXT, agent_kind TEXT, agent_meta TEXT
    );
    CREATE TABLE mcp_app_view_states (
      message_id TEXT PRIMARY KEY NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      server_id TEXT NOT NULL, server_revision TEXT NOT NULL, plugin_instance TEXT,
      state_json TEXT NOT NULL, byte_length INTEGER NOT NULL
    );
    -- Same columns as the real table: the Windows removal reads last_used_at.
    CREATE TABLE recent_workdirs (path TEXT PRIMARY KEY, last_used_at INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE bot_profiles (
      id TEXT PRIMARY KEY,
      display_name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      avatar TEXT NOT NULL DEFAULT '🤖',
      avatar_color TEXT NOT NULL DEFAULT 'violet',
      status TEXT NOT NULL DEFAULT 'active',
      hidden_at INTEGER,
      pinned_at INTEGER,
      attention_reason TEXT,
      attention_at INTEGER,
      current_version INTEGER NOT NULL DEFAULT 1,
      canonical_session_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE bot_session_links (
      id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL REFERENCES bot_profiles(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      profile_version INTEGER NOT NULL DEFAULT 1,
      role TEXT NOT NULL,
      route_key TEXT,
      created_at INTEGER NOT NULL,
      archived_at INTEGER
    );
    CREATE TABLE bot_lifecycle_events (
      id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL,
      session_id TEXT,
      event_type TEXT NOT NULL,
      payload_json TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL
    );
    CREATE TABLE bot_delegations (id TEXT PRIMARY KEY, requesting_bot_id TEXT, target_bot_id TEXT);
    CREATE TABLE bot_direct_message_threads (id TEXT PRIMARY KEY, bot_a_id TEXT, bot_b_id TEXT);
    CREATE TABLE bot_direct_messages (id TEXT PRIMARY KEY, sender_bot_id TEXT, recipient_bot_id TEXT);
    INSERT INTO bot_profiles (
      id, display_name, description, avatar, avatar_color, status,
      current_version, canonical_session_id, created_at, updated_at
    ) VALUES (
      'bot-1', 'Helper', '', '🤖', 'violet', 'active', 1, 'canonical', 1, 1
    );
    INSERT INTO sessions (id, source, status, updated_at) VALUES
      ('canonical', 'bot', 'active', 1),
      ('delegation-session', 'bot', 'active', 1);
    INSERT INTO bot_session_links VALUES
      ('link-canonical', 'bot-1', 'canonical', 1, 'canonical', NULL, 1, NULL),
      ('link-delegation', 'bot-1', 'delegation-session', 1, 'delegation', 'delegation:d-1', 1, NULL);
  `);
  return sqlite;
}

function row(sqlite: Database.Database, table: string, id: string) {
  return sqlite.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id) as Record<string, unknown>;
}

describe('Bot lifecycle coordinator', () => {
  let sqlite: Database.Database;
  let closeSession: ReturnType<typeof vi.fn>;
  let deleteProfileAndDetachSessions: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    h.broadcastRemoteResourceChanged.mockReset();
    sqlite = createDatabase();
    const db = drizzle(sqlite);
    h.db = db;
    h.tx = async (name, args) => runWorkerTx(sqlite, { name: name as never, args } as never);
    closeSession = vi.fn(async () => undefined);
    deleteProfileAndDetachSessions = vi.fn(async (
      botId: string,
      sessionIds: string[],
      keepTaskHistory: boolean,
    ) => {
      const status = keepTaskHistory ? 'archived' : 'deleted';
      for (const sessionId of sessionIds) {
        sqlite.prepare('UPDATE sessions SET source = ?, status = ? WHERE id = ?')
          .run('desktop', status, sessionId);
      }
      sqlite.prepare('DELETE FROM bot_profiles WHERE id = ?').run(botId);
    });
  });

  afterEach(() => {
    sqlite.close();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function service(hooks: Partial<import('../botLifecycleService.js').BotLifecycleServiceDeps> = {}) {
    return createBotLifecycleService({
      maker: { closeSession } as unknown as Maker,
      withTaskInputSuspended: async (_ids, work) => work(),
      deleteProfileAndDetachSessions,
      now: () => 10,
      ...hooks,
    });
  }

  it.each(['success', 'rollback', 'journal-write-failure', 'postcommit-failure'])(
    'coordinates permanent deletion with pending workspace relocation: %s', async (scenario) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-buddy-delete-move-'));
    const owner = path.join(root, 'owner');
    const home = path.join(owner, 'bots', 'bot-1');
    const target = path.join(root, 'external', 'workspace');
    try {
      await fs.mkdir(path.join(home, 'workspace'), { recursive: true });
      await fs.mkdir(path.dirname(target));
      vi.spyOn(appSessionState, 'ownerScopedUserDataPath').mockReturnValue(owner);
      vi.mocked(removeBotProfileFolder).mockImplementation(() => fs.rm(home, { recursive: true }));
      await requestWorkspaceMove(owner, 'bot-1', target, () => {});
      if (scenario === 'rollback') deleteProfileAndDetachSessions.mockRejectedValueOnce(new Error('deletion rolled back'));
      if (scenario === 'postcommit-failure') {
        const commit = deleteProfileAndDetachSessions.getMockImplementation()!;
        deleteProfileAndDetachSessions.mockImplementationOnce(async (botId: string, sessionIds: string[], keepTaskHistory: boolean) => {
          await commit(botId, sessionIds, keepTaskHistory);
          expect(row(sqlite, 'bot_profiles', botId)).toBeUndefined();
          throw new Error('task cleanup failed after commit');
        });
      }
      if (scenario === 'journal-write-failure') {
        const rename = fs.rename.bind(fs);
        vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
          if (String(to).endsWith('.json')) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
          return rename(from, to);
        });
      }
      const deletion = service().run({ botId: 'bot-1', action: 'delete', confirmName: 'Helper', keepTaskHistory: true });
      if (scenario === 'rollback') {
        await expect(deletion).rejects.toThrow('deletion rolled back');
        expect(row(sqlite, 'bot_profiles', 'bot-1')).toBeDefined();
        expect((await workspaceMoveStatus(owner, 'bot-1')).phase).toBe('pending');
        expect((await fs.stat(home)).isDirectory()).toBe(true);
        return;
      }
      const result = await deletion;
      expect(row(sqlite, 'bot_profiles', 'bot-1')).toBeUndefined();
      await expect(fs.lstat(home)).rejects.toMatchObject({ code: 'ENOENT' });
      expect((await workspaceMoveStatus(owner, 'bot-1')).phase).toBe(scenario === 'journal-write-failure' ? 'pending' : 'cancelled');
      if (scenario === 'journal-write-failure') expect(result.warnings).toContain('WORKSPACE_MOVE_CANCELLATION_PENDING');
      if (scenario === 'postcommit-failure') expect(result.warnings).toContain('DELETED_BOT_TASK_CLEANUP_PENDING');
      await expect(fs.lstat(target)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      vi.mocked(removeBotProfileFolder).mockReset();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('restarts only the canonical runtime and preserves ownership, history and delegated work', async () => {
    const restartRuntime = vi.fn(async (_id: string, assertCurrent: () => void) => assertCurrent());
    const lifecycle = service({ restartRuntime });
    const beforeLinks = sqlite.prepare('SELECT * FROM bot_session_links').all();
    const result = await lifecycle.run({ botId: 'bot-1', action: 'restart' });
    expect(restartRuntime).toHaveBeenCalledWith('canonical', expect.any(Function));
    expect(result).toMatchObject({ action: 'restart', status: 'active', affected: { sessions: 1 } });
    expect(sqlite.prepare('SELECT * FROM bot_session_links').all()).toEqual(beforeLinks);
    expect(row(sqlite, 'sessions', 'canonical').status).toBe('active');
    expect(row(sqlite, 'bot_profiles', 'bot-1').canonical_session_id).toBe('canonical');
    expect(closeSession).not.toHaveBeenCalled();
    expect(deleteProfileAndDetachSessions).not.toHaveBeenCalled();
  });

  it('coalesces duplicate restart clicks and permits retry after a failed close', async () => {
    let reject!: (error: Error) => void;
    const restartRuntime = vi.fn(() => new Promise<void>((_resolve, fail) => { reject = fail; }));
    const lifecycle = service({ restartRuntime });
    const first = lifecycle.run({ botId: 'bot-1', action: 'restart' });
    const second = lifecycle.run({ botId: 'bot-1', action: 'restart' });
    expect(second).toBe(first);
    const failed = expect(first).rejects.toThrow('Bot restart failed');
    await vi.waitFor(() => expect(restartRuntime).toHaveBeenCalledOnce());
    reject(new Error('close failed'));
    await failed;
    expect(row(sqlite, 'bot_profiles', 'bot-1').status).toBe('active');
    restartRuntime.mockImplementation(async () => undefined);
    await lifecycle.run({ botId: 'bot-1', action: 'restart' });
    expect(restartRuntime).toHaveBeenCalledTimes(2);
  });

  it.each(['paused', 'archived', 'deleting'])('does not restart a %s teammate', async (status) => {
    sqlite.prepare('UPDATE bot_profiles SET status = ? WHERE id = ?').run(status, 'bot-1');
    const restartRuntime = vi.fn();
    await expect(service({ restartRuntime }).run({ botId: 'bot-1', action: 'restart' }))
      .rejects.toThrow('Bot must be active');
    expect(restartRuntime).not.toHaveBeenCalled();
  });

  it('awaits pause/resume hooks and keeps permanent deletion retryable until cleanup succeeds', async () => {
    const onPaused = vi.fn(async () => {
      expect(row(sqlite, 'bot_profiles', 'bot-1').status).toBe('paused');
    });
    const onResumed = vi.fn(async () => {
      expect(row(sqlite, 'bot_profiles', 'bot-1').status).toBe('active');
    });
    const onBeforeDelete = vi.fn<() => Promise<void>>(async () => {
      expect(row(sqlite, 'bot_profiles', 'bot-1')).toBeDefined();
      throw new Error('cleanup failed');
    });
    const lifecycle = service({ onPaused, onResumed, onBeforeDelete });
    await lifecycle.run({ botId: 'bot-1', action: 'pause' });
    await lifecycle.run({ botId: 'bot-1', action: 'resume' });
    expect(onPaused).toHaveBeenCalledOnce();
    expect(onResumed).toHaveBeenCalledOnce();
    const request = { botId: 'bot-1', action: 'delete' as const, confirmName: 'Helper' };
    await expect(lifecycle.run(request)).rejects.toThrow('cleanup failed');
    expect(deleteProfileAndDetachSessions).not.toHaveBeenCalled();
    expect(row(sqlite, 'bot_profiles', 'bot-1').status).toBe('archived');
    onBeforeDelete.mockResolvedValue(undefined);
    await lifecycle.run(request);
    expect(deleteProfileAndDetachSessions).toHaveBeenCalledOnce();
    expect(onBeforeDelete.mock.invocationCallOrder.at(-1)).toBeLessThan(deleteProfileAndDetachSessions.mock.invocationCallOrder[0]);
  });

  it('pauses the Bot and closes its linked sessions', async () => {
    const result = await service().run({ botId: 'bot-1', action: 'pause' });

    expect(row(sqlite, 'bot_profiles', 'bot-1').status).toBe('paused');
    expect(
      sqlite.prepare(
        "SELECT session_id FROM bot_lifecycle_events WHERE event_type = 'pause-requested'",
      ).get(),
    ).toEqual({ session_id: 'canonical' });
    expect(closeSession).toHaveBeenCalledTimes(2);
    expect(closeSession).toHaveBeenCalledWith('canonical');
    expect(closeSession).toHaveBeenCalledWith('delegation-session');
    expect(result).toMatchObject({ status: 'paused', affected: { sessions: 2, delegations: 0 } });
    expect(h.broadcastRemoteResourceChanged).toHaveBeenCalledWith('bot-1');
  });

  it('reports committed deletion truthfully when post-commit secret cleanup needs retry', async () => {
    const onDeleted = vi.fn(async () => { throw new Error('fixture vault unavailable'); });
    const result = await service({ onDeleted }).run({ botId: 'bot-1', action: 'delete', confirmName: 'Helper' });
    expect(row(sqlite, 'bot_profiles', 'bot-1')).toBeUndefined();
    expect(result).toMatchObject({ status: 'deleted', warnings: ['IMPORTED_ENVIRONMENT_CLEANUP_PENDING'] });
  });

  it('uses the canonical registry even when the compatibility mirror disagrees', async () => {
    sqlite.prepare(
      "UPDATE bot_profiles SET canonical_session_id = 'stale-mirror' WHERE id = 'bot-1'",
    ).run();

    await service().run({ botId: 'bot-1', action: 'pause' });

    expect(
      sqlite.prepare(
        "SELECT session_id FROM bot_lifecycle_events WHERE event_type = 'pause-requested'",
      ).get(),
    ).toEqual({ session_id: 'canonical' });
    expect(closeSession).toHaveBeenCalledWith('canonical');
    expect(closeSession).not.toHaveBeenCalledWith('stale-mirror');
  });

  it('does not reclaim a mirror-only Session when the canonical registry is missing', async () => {
    sqlite.prepare(
      "DELETE FROM bot_session_links WHERE bot_id = 'bot-1' AND role = 'canonical'",
    ).run();

    await service().run({ botId: 'bot-1', action: 'pause' });

    expect(
      sqlite.prepare(
        "SELECT session_id FROM bot_lifecycle_events WHERE event_type = 'pause-requested'",
      ).get(),
    ).toEqual({ session_id: null });
    expect(closeSession).not.toHaveBeenCalledWith('canonical');
  });

  it('resumes a paused Bot back to active', async () => {
    const lifecycle = service();
    await lifecycle.run({ botId: 'bot-1', action: 'pause' });
    const result = await lifecycle.run({ botId: 'bot-1', action: 'resume' });

    expect(row(sqlite, 'bot_profiles', 'bot-1').status).toBe('active');
    expect(
      sqlite.prepare(
        "SELECT session_id FROM bot_lifecycle_events WHERE event_type = 'resumed'",
      ).get(),
    ).toEqual({ session_id: 'canonical' });
    expect(result.status).toBe('active');
    expect(h.broadcastRemoteResourceChanged).toHaveBeenLastCalledWith('bot-1');
  });

  it('refuses to resume or pause an archived Bot', async () => {
    sqlite.prepare("UPDATE bot_profiles SET status = 'archived' WHERE id = 'bot-1'").run();
    const lifecycle = service();

    await expect(lifecycle.run({ botId: 'bot-1', action: 'resume' })).rejects.toThrow('当前状态');
    await expect(lifecycle.run({ botId: 'bot-1', action: 'pause' })).rejects.toThrow('当前状态');
    expect(closeSession).not.toHaveBeenCalled();
  });

  it('fails closed before touching sessions when the pause transaction loses a concurrent race', async () => {
    const realTx = h.tx!;
    h.tx = vi.fn(async (name, args) => {
      if (name === 'bots.pauseLifecycle') {
        throw Object.assign(new Error('Bot 生命周期已被另一处操作更新'), { code: 'PRECONDITION_FAILED' });
      }
      return realTx(name, args);
    });
    const lifecycle = service();

    await expect(lifecycle.run({ botId: 'bot-1', action: 'pause' })).rejects.toThrow('已被另一处操作更新');
    expect(row(sqlite, 'bot_profiles', 'bot-1').status).toBe('active');
    expect(closeSession).not.toHaveBeenCalled();
  });

  it('coalesces simultaneous lifecycle actions for one Bot', async () => {
    let release!: () => void;
    closeSession.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    const lifecycle = service();
    const first = lifecycle.run({ botId: 'bot-1', action: 'pause' });
    const second = lifecycle.run({ botId: 'bot-1', action: 'pause' });
    await vi.waitFor(() => expect(closeSession).toHaveBeenCalled());
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(a).toEqual(b);
  });

  it('queues a different lifecycle action instead of losing it behind pause', async () => {
    let release!: () => void;
    closeSession.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    const lifecycle = service();
    const pausing = lifecycle.run({ botId: 'bot-1', action: 'pause' });
    const resuming = lifecycle.run({ botId: 'bot-1', action: 'resume' });
    await vi.waitFor(() => expect(closeSession).toHaveBeenCalled());
    expect(row(sqlite, 'bot_profiles', 'bot-1').status).toBe('paused');
    release();
    await pausing;
    await resuming;
    expect(row(sqlite, 'bot_profiles', 'bot-1').status).toBe('active');
  });

  it('permanently deletes a Bot without requiring confirmName and purges by default', async () => {
    const onDeleted = vi.fn();
    const result = await service({ onDeleted }).run({
      botId: 'bot-1',
      action: 'delete',
    });
    expect(result).toMatchObject({ action: 'delete', status: 'deleted' });
    expect(row(sqlite, 'bot_profiles', 'bot-1')).toBeUndefined();
    expect(deleteProfileAndDetachSessions).toHaveBeenCalledWith(
      'bot-1',
      expect.arrayContaining(['canonical', 'delegation-session']),
      false,
      [],
      { recycleWorktrees: true },
    );
    expect(onDeleted).toHaveBeenCalledWith(
      'bot-1',
      expect.any(Function),
      expect.objectContaining({
        keepLocalProject: false,
        retainedProjectDir: null,
      }),
    );
  });

  it('forwards skipCloudRetire to onDeleted when retiring from cloud sync', async () => {
    const onDeleted = vi.fn();
    await service({ onDeleted }).run({
      botId: 'bot-1',
      action: 'delete',
      keepLocalProject: false,
    }, undefined, { skipCloudRetire: true });
    expect(onDeleted).toHaveBeenCalledWith(
      'bot-1',
      expect.any(Function),
      expect.objectContaining({
        keepLocalProject: false,
        skipCloudRetire: true,
      }),
    );
  });

  it('promotes the workspace and preserves non-bot project sessions when keepLocalProject is true', async () => {
    const owner = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-keep-project-'));
    onTestFinished(() => fs.rm(owner, { recursive: true, force: true }));
    vi.spyOn(appSessionState, 'ownerScopedUserDataPath').mockReturnValue(owner);
    vi.spyOn(projectCreation, 'projectCreationRoot').mockResolvedValue(path.join(owner, 'projects'));
    const project = teammateWorkspaceDir(owner, 'bot-1');
    await fs.mkdir(path.join(project, '.cindy', 'automations'), { recursive: true });
    await fs.writeFile(path.join(project, 'notes.md'), 'keep me');
    await fs.writeFile(
      path.join(project, '.cindy', 'automations', 'schedules.json'),
      JSON.stringify({ version: 1, schedules: [{ id: 'auto-1', prompt: 'run', followTeammateModel: true }] }),
    );
    const listed = normalizeRecentWorkdirPath(project)!;
    sqlite.prepare('INSERT INTO recent_workdirs (path) VALUES (?)').run(listed);
    sqlite.prepare('INSERT INTO sessions (id, source, status, updated_at, working_dir, project_dir, worktree_path) VALUES (?, ?, ?, 1, ?, ?, ?)')
      .run('project-task', 'desktop', 'active', path.join(project, 'sub'), project, path.join(project, '.cindy-worktrees', 'wt-1'));
    sqlite.prepare('INSERT INTO sessions (id, source, status, updated_at, working_dir, project_dir, worktree_path) VALUES (?, ?, ?, 1, ?, ?, ?)')
      .run('worktree-only-task', 'desktop', 'active', null, null, path.join(project, '.cindy-worktrees', 'wt-2'));

    deleteProfileAndDetachSessions.mockImplementation(async (botId, sessionIds, keepTaskHistory, projectSessionIds, options) => {
      await runWorkerTx(sqlite, {
        name: 'bots.deleteProfile',
        args: {
          botId,
          sessionIds,
          keepTaskHistory,
          projectSessionIds,
          preserveProjectSessions: options?.preserveProjectSessions,
          oldProjectDir: options?.oldProjectDir,
          retainedProjectDir: options?.retainedProjectDir,
          at: 10,
        },
      });
    });

    const onDeleted = vi.fn();
    const lifecycle = service({ onDeleted });
    const request = { botId: 'bot-1', action: 'delete', keepLocalProject: true } as const;
    deleteProfileAndDetachSessions.mockRejectedValueOnce(new Error('Database busy'));
    await expect(lifecycle.run(request)).rejects.toThrow('Database busy');
    expect(onDeleted).not.toHaveBeenCalled();
    expect(closeSession).toHaveBeenCalledWith('project-task');
    const result = await lifecycle.run(request);

    expect(result).toMatchObject({ action: 'delete', status: 'deleted' });
    const ctx = onDeleted.mock.calls[0]?.[2];
    expect(ctx?.keepLocalProject).toBe(true);
    expect(typeof ctx?.retainedProjectDir).toBe('string');
    const retained = ctx.retainedProjectDir as string;
    onTestFinished(() => fs.rm(retained, { recursive: true, force: true }));
    expect(await fs.readFile(path.join(retained, 'notes.md'), 'utf8')).toBe('keep me');
    const automations = JSON.parse(await fs.readFile(path.join(retained, '.cindy', 'automations', 'schedules.json'), 'utf8'));
    expect(automations.schedules[0].followTeammateModel).toBeUndefined();
    const projectTaskRow = row(sqlite, 'sessions', 'project-task');
    expect(projectTaskRow).toMatchObject({
      status: 'active',
      working_dir: normalizeWorkingDirForStorage(path.join(retained, 'sub')),
      project_dir: retained,
    });
    expect(normalizeWorkingDirForStorage(projectTaskRow.worktree_path as string)).toBe(
      normalizeWorkingDirForStorage(path.join(retained, '.cindy-worktrees', 'wt-1')),
    );
    const worktreeOnlyRow = row(sqlite, 'sessions', 'worktree-only-task');
    expect(worktreeOnlyRow).toMatchObject({
      status: 'active',
      working_dir: null,
      project_dir: null,
    });
    expect(normalizeWorkingDirForStorage(worktreeOnlyRow.worktree_path as string)).toBe(
      normalizeWorkingDirForStorage(path.join(retained, '.cindy-worktrees', 'wt-2')),
    );
    expect(row(sqlite, 'sessions', 'canonical')).toMatchObject({
      source: 'bot',
      status: 'deleted',
    });
    expect(deleteProfileAndDetachSessions).toHaveBeenCalledWith(
      'bot-1',
      expect.arrayContaining(['canonical', 'delegation-session']),
      true,
      ['project-task'],
      expect.objectContaining({
        preserveProjectSessions: true,
        oldProjectDir: project,
        retainedProjectDir: retained,
        recycleWorktrees: false,
      }),
    );
  });

  it('relocates git worktree links and sessions.worktree_path during Host cloud companion removal with keep_project', async () => {
    const owner = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-keep-wt-')));
    onTestFinished(() => fs.rm(owner, { recursive: true, force: true }));
    vi.spyOn(appSessionState, 'ownerScopedUserDataPath').mockReturnValue(owner);
    vi.spyOn(projectCreation, 'projectCreationRoot').mockResolvedValue(path.join(owner, 'projects'));
    const project = teammateWorkspaceDir(owner, 'bot-1');
    const oldWt = path.join(project, '.cindy-worktrees', 'wt-cloud');
    const oldPosix = normalizeWorkingDirForStorage(project)!;
    await fs.mkdir(path.join(project, '.git', 'worktrees', 'wt-cloud'), { recursive: true });
    await fs.mkdir(oldWt, { recursive: true });
    await fs.writeFile(
      path.join(project, '.git', 'worktrees', 'wt-cloud', 'gitdir'),
      `${oldPosix}/.cindy-worktrees/wt-cloud/.git\n`,
    );
    await fs.writeFile(
      path.join(oldWt, '.git'),
      `gitdir: ${oldPosix}/.git/worktrees/wt-cloud\n`,
    );
    sqlite.prepare('INSERT INTO sessions (id, source, status, updated_at, working_dir, project_dir, worktree_path) VALUES (?, ?, ?, 1, ?, ?, ?)')
      .run('cloud-wt-task', 'desktop', 'active', oldWt, project, oldWt);

    const retire = createHostCompanionRemoval({
      captureOwner: () => ({ client: getDbClient(), userDataDir: owner, assertCurrent: () => {} }),
      deleteProjectSchedules: async () => 0,
      stopTask: async () => {},
      closeTask: closeSession,
      withTaskInputSuspended: async (_ids, work) => work(),
      tasksChanged: vi.fn(),
      onProjectChanged: vi.fn(),
    });
    await retire('bot-1', 'keep_project', () => {});

    const retained = path.join(owner, 'projects', 'Helper');
    const retainedPosix = normalizeWorkingDirForStorage(retained)!;
    const retainedWt = `${retainedPosix}/.cindy-worktrees/wt-cloud`;
    const cloudWtRow = row(sqlite, 'sessions', 'cloud-wt-task');
    expect(cloudWtRow).toMatchObject({
      status: 'active',
      working_dir: retainedWt,
      project_dir: retainedPosix,
    });
    expect(normalizeWorkingDirForStorage(cloudWtRow.worktree_path as string)).toBe(retainedWt);
    expect(
      await fs.readFile(path.join(retained, '.git', 'worktrees', 'wt-cloud', 'gitdir'), 'utf8'),
    ).toBe(`${retainedWt}/.git\n`);
    expect(
      await fs.readFile(path.join(retained, '.cindy-worktrees', 'wt-cloud', '.git'), 'utf8'),
    ).toBe(`gitdir: ${retainedPosix}/.git/worktrees/wt-cloud\n`);
  });

  it('discovers and rewrites sessions stored under the canonical path of a symlinked owner root', async () => {
    const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-sym-owner-')));
    onTestFinished(() => fs.rm(base, { recursive: true, force: true }));
    const realOwner = path.join(base, 'real-owner');
    const symlinkOwner = path.join(base, 'linked-owner');
    await fs.mkdir(realOwner, { recursive: true });
    await fs.symlink(realOwner, symlinkOwner, process.platform === 'win32' ? 'junction' : 'dir');
    vi.spyOn(appSessionState, 'ownerScopedUserDataPath').mockReturnValue(symlinkOwner);
    vi.spyOn(projectCreation, 'projectCreationRoot').mockResolvedValue(path.join(base, 'projects'));

    const canonicalWorkspace = teammateWorkspaceDir(realOwner, 'bot-1');
    const canonicalWt = path.join(canonicalWorkspace, '.cindy-worktrees', 'wt-real');
    await fs.mkdir(canonicalWt, { recursive: true });
    sqlite.prepare('INSERT INTO sessions (id, source, status, updated_at, working_dir, project_dir, worktree_path) VALUES (?, ?, ?, 1, ?, ?, ?)')
      .run('canonical-wt-task', 'desktop', 'active', canonicalWt, canonicalWorkspace, canonicalWt);

    const retire = createHostCompanionRemoval({
      captureOwner: () => ({ client: getDbClient(), userDataDir: symlinkOwner, assertCurrent: () => {} }),
      deleteProjectSchedules: async () => 0,
      stopTask: async () => {},
      closeTask: closeSession,
      withTaskInputSuspended: async (_ids, work) => work(),
      tasksChanged: vi.fn(),
      onProjectChanged: vi.fn(),
    });
    await retire('bot-1', 'keep_project', () => {});

    const retained = normalizeWorkingDirForStorage(path.join(base, 'projects', 'Helper'))!;
    const canonicalWtRow = row(sqlite, 'sessions', 'canonical-wt-task');
    expect(canonicalWtRow).toMatchObject({
      status: 'active',
      working_dir: `${retained}/.cindy-worktrees/wt-real`,
      project_dir: retained,
    });
    expect(normalizeWorkingDirForStorage(canonicalWtRow.worktree_path as string)).toBe(
      `${retained}/.cindy-worktrees/wt-real`,
    );
  });

  it('does not expand deletion scope to another companion when a bot home directory is symlinked', async () => {
    const owner = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-sym-bot-home-')));
    onTestFinished(() => fs.rm(owner, { recursive: true, force: true }));
    vi.spyOn(appSessionState, 'ownerScopedUserDataPath').mockReturnValue(owner);

    const victimWorkspace = teammateWorkspaceDir(owner, 'bot-victim');
    const attackerHome = path.dirname(teammateWorkspaceDir(owner, 'bot-1'));
    await fs.mkdir(victimWorkspace, { recursive: true });
    await fs.mkdir(path.dirname(attackerHome), { recursive: true });
    await fs.symlink(path.dirname(victimWorkspace), attackerHome, process.platform === 'win32' ? 'junction' : 'dir');

    sqlite.prepare('INSERT INTO sessions (id, source, status, updated_at, working_dir, project_dir) VALUES (?, ?, ?, 1, ?, ?)')
      .run('victim-task', 'desktop', 'active', victimWorkspace, victimWorkspace);

    deleteProfileAndDetachSessions.mockImplementation(async (botId, sessionIds, keepTaskHistory, projectSessionIds) => {
      await runWorkerTx(sqlite, {
        name: 'bots.deleteProfile',
        args: { botId, sessionIds, keepTaskHistory, projectSessionIds, at: 10 },
      });
    });

    await service().run({ botId: 'bot-1', action: 'delete', confirmName: 'Helper', keepLocalProject: false });
    expect(row(sqlite, 'sessions', 'victim-task')).toMatchObject({
      status: 'active',
      working_dir: victimWorkspace,
    });
  });

  it('does not delete a session that moved to another project while retaining a stale worktree_path', async () => {
    const owner = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-stale-wt-purge-')));
    onTestFinished(() => fs.rm(owner, { recursive: true, force: true }));
    vi.spyOn(appSessionState, 'ownerScopedUserDataPath').mockReturnValue(owner);

    const botWorkspace = teammateWorkspaceDir(owner, 'bot-1');
    const unrelatedProject = path.join(owner, 'unrelated-project');
    await fs.mkdir(botWorkspace, { recursive: true });
    await fs.mkdir(unrelatedProject, { recursive: true });
    sqlite.prepare('INSERT INTO sessions (id, source, status, updated_at, working_dir, project_dir, worktree_path) VALUES (?, ?, ?, 1, ?, ?, ?)')
      .run(
        'moved-session',
        'desktop',
        'active',
        unrelatedProject,
        unrelatedProject,
        path.join(botWorkspace, '.cindy-worktrees', 'recycled-wt'),
      );
    sqlite.prepare('INSERT INTO sessions (id, source, status, updated_at, working_dir, project_dir, worktree_path) VALUES (?, ?, ?, 1, ?, ?, ?)')
      .run(
        'cleared-dir-worktree-only',
        'desktop',
        'active',
        null,
        null,
        path.join(botWorkspace, '.cindy-worktrees', 'recycled-wt-2'),
      );
    sqlite.prepare('INSERT INTO sessions (id, source, status, updated_at, working_dir, project_dir) VALUES (?, ?, ?, 1, ?, ?)')
      .run(
        'nested-project-dir-external-working-dir',
        'desktop',
        'active',
        unrelatedProject,
        path.join(botWorkspace, 'subproject'),
      );

    deleteProfileAndDetachSessions.mockImplementation(async (botId, sessionIds, keepTaskHistory, projectSessionIds) => {
      await runWorkerTx(sqlite, {
        name: 'bots.deleteProfile',
        args: { botId, sessionIds, keepTaskHistory, projectSessionIds, at: 10 },
      });
    });

    await service().run({ botId: 'bot-1', action: 'delete', confirmName: 'Helper', keepLocalProject: false });
    expect(row(sqlite, 'sessions', 'moved-session')).toMatchObject({
      status: 'active',
      working_dir: unrelatedProject,
      project_dir: unrelatedProject,
    });
    expect(row(sqlite, 'sessions', 'cleared-dir-worktree-only')).toMatchObject({
      status: 'active',
      working_dir: null,
      project_dir: null,
    });
    expect(row(sqlite, 'sessions', 'nested-project-dir-external-working-dir')).toMatchObject({
      status: 'active',
      working_dir: unrelatedProject,
    });
  });

  it('keeps a workspace with obsolete non-directory worktree ancestors and repairs innermost nested worktree links', async () => {
    const owner = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-hist-file-subdir-')));
    onTestFinished(() => fs.rm(owner, { recursive: true, force: true }));
    vi.spyOn(appSessionState, 'ownerScopedUserDataPath').mockReturnValue(owner);
    vi.spyOn(projectCreation, 'projectCreationRoot').mockResolvedValue(path.join(owner, 'projects'));

    const project = teammateWorkspaceDir(owner, 'bot-1');
    const nestedSubRepo = path.join(project, '.cindy-worktrees', 'outer', 'subrepo');
    const nestedInnerWt = path.join(nestedSubRepo, '.cindy-worktrees', 'inner');
    await fs.mkdir(path.join(nestedSubRepo, '.git', 'worktrees', 'inner'), { recursive: true });
    await fs.mkdir(nestedInnerWt, { recursive: true });
    const oldSubPosix = normalizeWorkingDirForStorage(nestedSubRepo)!;
    await fs.writeFile(
      path.join(nestedSubRepo, '.git', 'worktrees', 'inner', 'gitdir'),
      `${oldSubPosix}/.cindy-worktrees/inner/.git\n`,
    );
    await fs.writeFile(
      path.join(nestedInnerWt, '.git'),
      `gitdir: ${oldSubPosix}/.git/worktrees/inner\n`,
    );
    await fs.writeFile(path.join(project, 'src'), 'now-a-file');
    sqlite.prepare('INSERT INTO sessions (id, source, status, updated_at, working_dir, project_dir, worktree_path) VALUES (?, ?, ?, 1, ?, ?, ?)')
      .run(
        'historical-subdir-task',
        'desktop',
        'active',
        path.join(project, 'src', 'subdir'),
        project,
        path.join(project, 'src', '.cindy-worktrees', 'obsolete-wt'),
      );
    sqlite.prepare('INSERT INTO sessions (id, source, status, updated_at, working_dir, project_dir) VALUES (?, ?, ?, 1, ?, ?)')
      .run('nested-inner-task', 'desktop', 'active', path.join(nestedInnerWt, 'pkg'), project);
    const otherProject = path.join(owner, 'other-project');
    await fs.mkdir(otherProject, { recursive: true });
    sqlite.prepare('INSERT INTO sessions (id, source, status, updated_at, working_dir, project_dir, worktree_path) VALUES (?, ?, ?, 1, ?, ?, ?)')
      .run(
        'moved-with-hibernated-wt',
        'desktop',
        'active',
        otherProject,
        otherProject,
        path.join(project, '.cindy-worktrees', 'hibernated-from-bot'),
      );
    sqlite.prepare('INSERT INTO sessions (id, source, status, updated_at, working_dir, project_dir, worktree_path, remote_host_id) VALUES (?, ?, ?, 1, ?, ?, ?, ?)')
      .run(
        'remote-owned-session',
        'bot',
        'active',
        project,
        project,
        path.join(project, '.cindy-worktrees', 'remote-wt'),
        'remote-host-1',
      );
    sqlite.prepare("INSERT INTO bot_session_links (id, bot_id, session_id, role, created_at) VALUES ('link-remote', 'bot-1', 'remote-owned-session', 'delegation', 1)").run();

    const retire = createHostCompanionRemoval({
      captureOwner: () => ({ client: getDbClient(), userDataDir: owner, assertCurrent: () => {} }),
      deleteProjectSchedules: async () => 0,
      stopTask: async () => {},
      closeTask: closeSession,
      withTaskInputSuspended: async (_ids, work) => work(),
      tasksChanged: vi.fn(),
      onProjectChanged: vi.fn(),
    });
    await retire('bot-1', 'keep_project', () => {});

    const retained = normalizeWorkingDirForStorage(path.join(owner, 'projects', 'Helper'))!;
    const historicalSubdirRow = row(sqlite, 'sessions', 'historical-subdir-task');
    expect(historicalSubdirRow).toMatchObject({
      status: 'active',
      working_dir: `${retained}/src/subdir`,
      project_dir: retained,
    });
    expect(normalizeWorkingDirForStorage(historicalSubdirRow.worktree_path as string)).toBe(
      `${retained}/src/.cindy-worktrees/obsolete-wt`,
    );
    const movedHibernatedRow = row(sqlite, 'sessions', 'moved-with-hibernated-wt');
    expect(movedHibernatedRow).toMatchObject({
      status: 'active',
      working_dir: otherProject,
      project_dir: otherProject,
    });
    expect(normalizeWorkingDirForStorage(movedHibernatedRow.worktree_path as string)).toBe(
      `${retained}/.cindy-worktrees/hibernated-from-bot`,
    );
    expect(row(sqlite, 'sessions', 'remote-owned-session')).toMatchObject({
      working_dir: project,
      project_dir: project,
      worktree_path: path.join(project, '.cindy-worktrees', 'remote-wt'),
    });
    const retainedSubRepo = path.join(owner, 'projects', 'Helper', '.cindy-worktrees', 'outer', 'subrepo');
    const retainedSubPosix = normalizeWorkingDirForStorage(retainedSubRepo)!;
    expect(
      await fs.readFile(path.join(retainedSubRepo, '.git', 'worktrees', 'inner', 'gitdir'), 'utf8'),
    ).toBe(`${retainedSubPosix}/.cindy-worktrees/inner/.git\n`);
    expect(
      await fs.readFile(path.join(retainedSubRepo, '.cindy-worktrees', 'inner', '.git'), 'utf8'),
    ).toBe(`gitdir: ${retainedSubPosix}/.git/worktrees/inner\n`);
  });

  it.each([
    "INSERT INTO bot_delegations VALUES ('shared', 'other-bot', 'bot-1')",
    "INSERT INTO bot_delegations VALUES ('shared', 'bot-1', 'other-bot')",
    "INSERT INTO bot_direct_message_threads VALUES ('shared', 'bot-1', 'other-bot')",
    "INSERT INTO bot_direct_messages VALUES ('shared', 'other-bot', 'bot-1')",
  ])('deletes the Bot without clearing existing shared-history rows: %s', async (insert) => {
    sqlite.exec(insert);
    const sharedRows = sqlite.prepare('SELECT * FROM bot_delegations').all().length
      + sqlite.prepare('SELECT * FROM bot_direct_message_threads').all().length
      + sqlite.prepare('SELECT * FROM bot_direct_messages').all().length;
    await expect(service().run({
      botId: 'bot-1', action: 'delete', confirmName: 'Helper', keepTaskHistory: true,
    })).resolves.toMatchObject({ status: 'deleted' });
    expect(sqlite.prepare("SELECT id FROM bot_profiles WHERE id = 'bot-1'").get()).toBeUndefined();
    expect(sqlite.prepare('SELECT * FROM bot_delegations').all().length
      + sqlite.prepare('SELECT * FROM bot_direct_message_threads').all().length
      + sqlite.prepare('SELECT * FROM bot_direct_messages').all().length).toBe(sharedRows);
    expect(deleteProfileAndDetachSessions).toHaveBeenCalled();
  });

  it('pauses, archives and detaches sessions when permanently deleting a Bot', async () => {
    const result = await service({
      onBeforeDelete: () => {
        expect(row(sqlite, 'bot_session_links', 'link-canonical').role).toBe('history');
        expect(row(sqlite, 'bot_session_links', 'link-delegation').role).toBe('history');
      },
    }).run({
      botId: 'bot-1',
      action: 'delete',
      confirmName: 'Helper',
      keepTaskHistory: true,
    });

    expect(sqlite.prepare("SELECT id FROM bot_profiles WHERE id = 'bot-1'").get()).toBeUndefined();
    expect(sqlite.prepare('SELECT id FROM bot_session_links').all()).toEqual([]);
    expect(deleteProfileAndDetachSessions).toHaveBeenCalledWith(
      'bot-1',
      expect.arrayContaining(['canonical', 'delegation-session']),
      true,
      [],
      { recycleWorktrees: false },
    );
    expect(row(sqlite, 'sessions', 'canonical')).toMatchObject({
      source: 'desktop',
      status: 'archived',
    });
    expect(result).toMatchObject({ action: 'delete', status: 'deleted', affected: { sessions: 2 } });
  });

  it.each(['active', 'archived', 'host'] as const)('keeps collaboration history when deleting a companion via %s', async (scenario) => {
    const owner = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-companion-removal-'));
    onTestFinished(() => fs.rm(owner, { recursive: true, force: true }));
    vi.spyOn(appSessionState, 'ownerScopedUserDataPath').mockReturnValue(owner);
    const project = teammateWorkspaceDir(owner, 'bot-1');
    const independent = path.join(owner, 'independent-project');
    sqlite.exec(`
      CREATE TABLE orca_teams (
        id TEXT PRIMARY KEY,
        lead_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        status TEXT NOT NULL
      );
      CREATE TABLE orca_workers (
        id TEXT PRIMARY KEY,
        team_id TEXT NOT NULL REFERENCES orca_teams(id) ON DELETE CASCADE,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE
      );
      INSERT INTO bot_profiles (id, display_name, canonical_session_id, created_at, updated_at)
        VALUES ('bot-2', 'Other companion', 'other-companion-task', 1, 1);
      INSERT INTO sessions (id, source, status, updated_at) VALUES ('other-companion-task', 'bot', 'active', 1);
      INSERT INTO bot_session_links (id, bot_id, session_id, role, created_at)
        VALUES ('other-link', 'bot-2', 'other-companion-task', 'canonical', 1);
      INSERT INTO messages (id, session_id, content) VALUES ('companion-message', 'canonical', 'Original conversation');
    `);
    const insertSession = sqlite.prepare(`INSERT INTO sessions (id, source, status, updated_at, working_dir, project_dir)
      VALUES (?, 'desktop', 'active', 1, ?, ?)`);
    const insertLink = sqlite.prepare(`INSERT INTO bot_session_links (id, bot_id, session_id, role, created_at)
      VALUES (?, 'bot-1', ?, ?, 1)`);
    const insertMessage = sqlite.prepare('INSERT INTO messages (id, session_id, content) VALUES (?, ?, ?)');
    const collaboration = [
      { id: 'independent-lead', workingDir: independent, projectDir: project },
      { id: 'companion-worker', workingDir: path.join(independent, 'src'), projectDir: project },
      { id: 'inherited-lead', workingDir: path.join(project, 'src'), projectDir: null },
      { id: 'legacy-project-task', workingDir: null, projectDir: project },
      { id: 'remote-lead', workingDir: project, projectDir: project },
    ];
    for (const { id, workingDir, projectDir } of collaboration) {
      insertSession.run(id, workingDir, projectDir);
      insertLink.run(`link-${id}`, id, scenario === 'archived' ? 'history' : 'collab');
      insertMessage.run(`message-${id}`, id, `History of ${id}`);
    }
    insertSession.run('unlinked-project-task', project, project);
    sqlite.prepare("UPDATE sessions SET worktree_path = ? WHERE id = 'companion-worker'").run(independent);
    sqlite.exec(`
      UPDATE sessions SET remote_host_id = 'remote-host' WHERE id = 'remote-lead';
      INSERT INTO orca_teams VALUES ('independent-team', 'independent-lead', 'active'), ('inherited-team', 'inherited-lead', 'active');
      INSERT INTO orca_workers VALUES ('worker-id', 'independent-team', 'companion-worker');
    `);
    if (scenario === 'archived') {
      sqlite.exec(`
        UPDATE bot_profiles SET status = 'archived' WHERE id = 'bot-1';
        UPDATE sessions SET status = 'archived' WHERE source = 'bot' AND id != 'other-companion-task';
        UPDATE bot_session_links SET role = 'history' WHERE bot_id = 'bot-1';
      `);
    }
    const readMessages = () => sqlite.prepare('SELECT * FROM messages ORDER BY id').all();
    const messagesBefore = readMessages();
    const linkedIds = ['canonical', 'delegation-session', ...collaboration.map(({ id }) => id)];
    const taskIds = [...linkedIds, 'unlinked-project-task'].sort();
    if (scenario === 'host') {
      const stopped: string[] = [];
      const suspendInput = vi.fn((ids: string[]) => { expect([...ids].sort()).toEqual(taskIds); });
      const retire = createHostCompanionRemoval({
        captureOwner: () => ({ client: getDbClient(), userDataDir: owner, assertCurrent: () => {} }),
        deleteProjectSchedules: async (_directory, cleanup) => { await cleanup?.finish(); return 0; },
        stopTask: async (id) => { stopped.push(id); },
        closeTask: closeSession,
        withTaskInputSuspended: async (ids, work) => { suspendInput(ids); return work(); },
        tasksChanged: vi.fn(),
        onProjectChanged: vi.fn(),
      });
      await retire('bot-1', 'purge', () => {});
      expect(suspendInput).toHaveBeenCalledOnce();
      expect(stopped.sort()).toEqual(taskIds);
    } else {
      deleteProfileAndDetachSessions.mockImplementation(async (botId, sessionIds, keepTaskHistory, projectSessionIds) => {
        await runWorkerTx(sqlite, { name: 'bots.deleteProfile', args: {
          botId, sessionIds, keepTaskHistory, projectSessionIds, at: 10,
        } });
      });
      await expect(service().run({
        botId: 'bot-1', action: 'delete', confirmName: 'Helper', keepTaskHistory: true,
      })).resolves.toMatchObject({ status: 'deleted', affected: { sessions: taskIds.length } });
    }

    expect(row(sqlite, 'bot_profiles', 'bot-1')).toBeUndefined();
    expect(sqlite.prepare('SELECT id, bot_id FROM bot_session_links').all()).toEqual([{ id: 'other-link', bot_id: 'bot-2' }]);
    const retiredStatus = scenario === 'host' ? 'deleted' : 'archived';
    expect(row(sqlite, 'sessions', 'canonical')).toMatchObject({ source: 'desktop', status: retiredStatus });
    expect.soft(row(sqlite, 'sessions', 'independent-lead'), 'external directory').toMatchObject({ source: 'desktop', status: 'active' });
    expect.soft(row(sqlite, 'sessions', 'companion-worker'), 'external worktree subdirectory').toMatchObject({ source: 'desktop', status: 'active' });
    for (const [id, workingDir] of [['independent-lead', independent], ['companion-worker', path.join(independent, 'src')]]) {
      await expect(hydrateBotProfileRuntime({
        id, workingDir, agentKind: 'claude-code', model: 'm', vendorOptions: { collabBotId: 'bot-1' },
      }, {}, { persistSnapshot: false })).resolves.toBeNull();
    }
    expect(row(sqlite, 'sessions', 'inherited-lead')).toMatchObject({ source: 'desktop', status: retiredStatus });
    expect(row(sqlite, 'sessions', 'legacy-project-task')).toMatchObject({ source: 'desktop', status: retiredStatus });
    expect(row(sqlite, 'sessions', 'remote-lead')).toMatchObject({ source: 'desktop', status: 'active' });
    expect(row(sqlite, 'sessions', 'unlinked-project-task')).toMatchObject({ source: 'desktop', status: retiredStatus });
    expect(readMessages()).toEqual(messagesBefore);
    expect(row(sqlite, 'orca_teams', 'independent-team')).toMatchObject({ lead_session_id: 'independent-lead', status: 'active' });
    expect(row(sqlite, 'orca_teams', 'inherited-team')).toMatchObject({ lead_session_id: 'inherited-lead', status: 'active' });
    expect(row(sqlite, 'orca_workers', 'worker-id')).toMatchObject({ team_id: 'independent-team', session_id: 'companion-worker' });
    expect(row(sqlite, 'bot_profiles', 'bot-2')).toMatchObject({ status: 'active', canonical_session_id: 'other-companion-task' });
    expect(row(sqlite, 'sessions', 'other-companion-task')).toMatchObject({ source: 'bot', status: 'active' });
    expect(closeSession.mock.calls.flat().sort()).toEqual((scenario === 'active' ? [...taskIds, ...linkedIds] : taskIds).sort());
  });

  it('keeps transcripts as ordinary deleted tasks when discarding history', async () => {
    const result = await service().run({
      botId: 'bot-1',
      action: 'delete',
      confirmName: 'Helper',
      keepTaskHistory: false,
    });

    expect(deleteProfileAndDetachSessions).toHaveBeenCalledWith(
      'bot-1',
      expect.arrayContaining(['canonical', 'delegation-session']),
      false,
      [],
      { recycleWorktrees: true },
    );
    expect(result).toMatchObject({ action: 'delete', status: 'deleted' });
  });

  it.each([
    { name: 'only the Host opening', retain: false },
    { name: 'real user history', retain: true, role: 'user' },
    { name: 'real assistant history', retain: true, role: 'assistant' },
    { name: 'unknown legacy history', retain: true, legacy: true },
  ])('preserves the opening identity through the full archive and delete lifecycle: $name', async testCase => {
    const text = 'Hi, I can help.';
    const agentMeta = testCase.legacy ? null : JSON.stringify({ botOpening: { botId: 'bot-1', invitationId: 'inv-1', text } });
    sqlite.prepare(`INSERT INTO messages (id, session_id, client_id, role, content, agent_meta)
      VALUES ('opening', 'canonical', 'bot-opening:inv-1', 'assistant', ?, ?)`).run(text, agentMeta);
    if (testCase.role) sqlite.prepare(`INSERT INTO messages (id, session_id, role, content)
      VALUES ('real-history', 'canonical', ?, 'Keep this history')`).run(testCase.role);
    const before = sqlite.prepare('SELECT * FROM messages ORDER BY id').all();
    const deletion = vi.fn(async (botId: string, sessionIds: string[], keepTaskHistory: boolean, projectSessionIds?: string[]) => {
      expect(row(sqlite, 'bot_session_links', 'link-canonical')).toMatchObject({ role: 'history' });
      await runWorkerTx(sqlite, { name: 'bots.deleteProfile', args: { botId, sessionIds, keepTaskHistory, projectSessionIds, at: 10 } });
    });
    await service({ deleteProfileAndDetachSessions: deletion }).run({
      botId: 'bot-1', action: 'delete', confirmName: 'Helper', keepTaskHistory: true,
    });
    expect(deletion).toHaveBeenCalledOnce();
    expect(row(sqlite, 'sessions', 'canonical')).toMatchObject({
      source: testCase.retain ? 'desktop' : 'bot', status: testCase.retain ? 'archived' : 'deleted',
    });
    expect(sqlite.prepare('SELECT * FROM messages ORDER BY id').all()).toEqual(before);
  });

  it('takes the teammate project and the tasks in it along when deleting', async () => {
    deleteProfileAndDetachSessions.mockImplementation(async (botId, sessionIds, keepTaskHistory, projectSessionIds) => {
      await runWorkerTx(sqlite, { name: 'bots.deleteProfile', args: {
        botId, sessionIds, keepTaskHistory, projectSessionIds, at: 10,
      } });
    });
    const project = teammateWorkspaceDir(ownerScopedUserDataPath(), 'bot-1');
    sqlite.prepare('INSERT INTO sessions (id, source, status, updated_at, working_dir, project_dir) VALUES (?, ?, ?, 1, ?, ?)')
      .run('automation-run', 'scheduler', 'active', project, null);
    sqlite.prepare('INSERT INTO sessions (id, source, status, updated_at, working_dir, project_dir) VALUES (?, ?, ?, 1, ?, ?)')
      .run('opened-task', 'desktop', 'active', `${project}/notes`, project);
    sqlite.prepare('INSERT INTO sessions (id, source, status, updated_at, working_dir, project_dir) VALUES (?, ?, ?, 1, ?, ?)')
      .run('neighbour', 'desktop', 'active', `${project}-other`, `${project}-other`);
    const listed = [project, `${project}-other`].map(dir => normalizeRecentWorkdirPath(dir)!);
    sqlite.prepare('INSERT INTO recent_workdirs (path) VALUES (?), (?)').run(...listed);

    const result = await service().run({ botId: 'bot-1', action: 'delete', confirmName: 'Helper', keepTaskHistory: false });

    expect(deleteProfileAndDetachSessions).toHaveBeenCalledWith('bot-1', expect.arrayContaining(['canonical']), false,
      ['automation-run', 'opened-task'], { recycleWorktrees: true });
    expect(closeSession).toHaveBeenCalledWith('automation-run');
    expect(closeSession).not.toHaveBeenCalledWith('neighbour');
    expect(row(sqlite, 'sessions', 'automation-run').status).toBe('deleted');
    expect(row(sqlite, 'sessions', 'opened-task').status).toBe('deleted');
    expect(row(sqlite, 'sessions', 'neighbour').status).toBe('active');
    expect(sqlite.prepare('SELECT path FROM recent_workdirs').pluck().all()).toEqual([listed[1]]);
    expect(result).toMatchObject({ status: 'deleted', affected: { sessions: 4 } });
  });

  describe.each([
    { name: 'Windows drive', platform: 'win32', owner: String.raw`C:\Users\Fixture_é%！!\owners\owner` },
    { name: 'Windows UNC', platform: 'win32', owner: String.raw`\\server\share\Fixture\owners\owner` },
    { name: 'Windows long drive', platform: 'win32', owner: String.raw`\\?\C:\Users\Fixture\owners\owner` },
    { name: 'Windows long UNC', platform: 'win32', owner: String.raw`\\?\UNC\server\share\Fixture\owners\owner` },
    { name: 'POSIX case and literal backslash', platform: 'linux', owner: String.raw`/Owners/Fixture_%!\literal/owner` },
  ])('$name project deletion', ({ platform, owner }) => {
    it.each([true, false])('keeps only matching tasks in the deletion transaction (history=%s)', async (keepTaskHistory) => {
      const pathApi = platform === 'win32' ? path.win32 : path.posix;
      const project = pathApi.join(owner, 'bots', 'bot-1', 'workspace');
      vi.stubGlobal('process', { ...process, platform });
      vi.spyOn(appSessionState, 'ownerScopedUserDataPath').mockReturnValue(owner);
      vi.spyOn(botProjectMemory, 'teammateWorkspaceDir').mockReturnValue(project);
      vi.spyOn(workspaceMoves, 'withWorkspaceMoveDeletion').mockImplementation(async (_root, _bot, assertCurrent, remove) => {
        assertCurrent();
        return remove(async () => {});
      });
      const stored = platform === 'win32'
        ? project.replace(/^\\\\\?\\UNC\\/, '//').replace(/^\\\\\?\\/, '').replace(/\\/g, '/')
        : project;
      const insert = sqlite.prepare('INSERT INTO sessions (id, source, status, updated_at, working_dir, project_dir) VALUES (?, ?, ?, 1, ?, ?)');
      insert.run('project-only', 'desktop', 'active', '/unrelated/worktree', stored);
      insert.run('working-only', 'scheduler', 'active', stored, null);
      insert.run('nested', 'desktop', 'active', `${stored}/notes/subdir`, null);
      insert.run('case-variant', 'desktop', 'active', null, stored.toUpperCase());
      insert.run('nested-case', 'desktop', 'active', `${stored.toUpperCase()}/notes`, null);
      insert.run('native', 'desktop', 'active', pathApi.join(project, 'native'), null);
      insert.run('neighbour', 'desktop', 'active', `${stored}-other/notes`, `${stored}-other`);
      insert.run('other-owner', 'desktop', 'active', stored.replace('Fixture', 'Other'), null);
      insert.run('other-project', 'desktop', 'active', '/unrelated/worktree', '/unrelated');
      insert.run('deleted', 'desktop', 'deleted', stored, stored);
      if (platform !== 'win32') {
        insert.run('backslash-is-not-separator', 'desktop', 'active', `${stored}\\notes`, null);
        insert.run('different-literal', 'desktop', 'active', stored.replace('\\literal', '/literal'), null);
      }
      for (const sessionId of ['canonical', 'project-only', 'neighbour']) {
        sqlite.prepare('INSERT INTO messages (id, session_id, content) VALUES (?, ?, ?)')
          .run(`message-${sessionId}`, sessionId, '{}');
        sqlite.prepare('INSERT INTO mcp_app_view_states VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(`message-${sessionId}`, sessionId, 'fixture-server', 'revision', null, '{}', 2);
      }
      const deletion = vi.fn(async (botId: string, sessionIds: string[], keep: boolean, projectSessionIds?: string[]) => {
        await runWorkerTx(sqlite, { name: 'bots.deleteProfile', args: {
          botId, sessionIds, keepTaskHistory: keep, projectSessionIds, at: 10,
        } });
      });

      const result = await service({ deleteProfileAndDetachSessions: deletion }).run({
        botId: 'bot-1', action: 'delete', confirmName: 'Helper', keepTaskHistory,
      });

      const matched = ['project-only', 'working-only', 'nested', 'native'];
      const untouched = ['neighbour', 'other-owner', 'other-project'];
      (platform === 'win32' ? matched : untouched).push('case-variant', 'nested-case');
      if (platform !== 'win32') untouched.push('backslash-is-not-separator', 'different-literal');
      const expectedStatus = keepTaskHistory ? 'archived' : 'deleted';
      for (const id of matched) {
        expect(row(sqlite, 'sessions', id), id).toMatchObject({ status: expectedStatus, updated_at: 10 });
        expect(closeSession).toHaveBeenCalledWith(id);
      }
      for (const id of untouched) {
        expect(row(sqlite, 'sessions', id), id).toMatchObject({ status: 'active', updated_at: 1 });
        expect(closeSession).not.toHaveBeenCalledWith(id);
      }
      expect(row(sqlite, 'sessions', 'deleted')).toMatchObject({ status: 'deleted', updated_at: 1 });
      expect(closeSession).not.toHaveBeenCalledWith('deleted');
      expect(deletion.mock.calls[0][3]?.sort()).toEqual(matched.sort());
      expect(row(sqlite, 'sessions', 'canonical').status).toBe(expectedStatus);
      expect(row(sqlite, 'bot_profiles', 'bot-1')).toBeUndefined();
      expect(result).toMatchObject({ status: 'deleted', affected: { sessions: matched.length + 2 } });
      expect(sqlite.prepare('SELECT session_id FROM mcp_app_view_states ORDER BY session_id').pluck().all())
        .toEqual(keepTaskHistory ? ['canonical', 'neighbour', 'project-only'] : ['neighbour']);
      expect(sqlite.prepare('SELECT COUNT(*) FROM messages').pluck().get()).toBe(3);
    });
  });
});
