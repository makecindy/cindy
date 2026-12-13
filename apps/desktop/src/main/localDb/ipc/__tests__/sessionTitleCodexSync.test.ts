import Database from 'better-sqlite3';
import os from 'node:os';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { sessions } from '../../schema';

const h = vi.hoisted(() => ({
  db: null as ReturnType<typeof drizzle> | null,
  sqlite: null as InstanceType<typeof import('better-sqlite3')> | null,
  snapshot: null as { client: { drizzle: ReturnType<typeof drizzle> | null }; userId: string; clientEpoch: number } | null,
  ownerCurrent: true,
}));

vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir(), once: vi.fn() },
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../../../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../client/current', () => ({
  getDbClient: () => ({
    drizzle: h.db,
    tx: async (op: string, args: { changes: Array<{ sessionId: string; title: string }> }) => {
      if (op !== 'sessions.renameTitles') throw new Error(`unexpected tx ${op}`);
      const out: Array<{
        sessionId: string;
        currentTitle: string | null;
        newTitle: string;
        workingDir: string | null;
        updatedAt: string;
      }> = [];
      for (const change of args.changes) {
        const [before] = await h.db!.select().from(sessions).where(eq(sessions.id, change.sessionId));
        await h.db!
          .update(sessions)
          .set({ title: change.title, titleSource: 'user' })
          .where(eq(sessions.id, change.sessionId));
        out.push({
          sessionId: change.sessionId,
          currentTitle: before?.title ?? null,
          newTitle: change.title,
          workingDir: before?.workingDir ?? null,
          updatedAt: new Date(before?.updatedAt ?? Date.now()).toISOString(),
        });
      }
      return out;
    },
  }),
  getCurrentDbClientUserId: () => 'test-user',
  getCurrentDbClientSnapshot: () => h.snapshot,
}));
vi.mock('../../dialogueWorkspace', () => ({ ensureDialogueWorkspaceDir: vi.fn() }));
vi.mock('../../../git-context/prRefsStore', () => ({
  recomputePrRefsForSession: vi.fn(async () => undefined),
}));
vi.mock('../../../imageCacheStore.desktop', () => ({ removeSession: vi.fn(async () => undefined) }));
vi.mock('../recentWorkdirs', () => ({ upsertRecentWorkdir: vi.fn(async () => undefined) }));
vi.mock('../../../device-link/broadcast-tap.js', () => ({
  captureDataOwnerBroadcastScope: () => ({ ownerStamp: { dataOwnerId: 'test-user', ownerGeneration: 1 } }),
  isDataOwnerBroadcastScopeCurrent: () => h.ownerCurrent,
  getSafeDataOwnerPushStamp: vi.fn(() => ({ dataOwnerId: 'test-user', ownerGeneration: 1 })),
  tapWindowBroadcast: vi.fn(),
}));
vi.mock('../../agentIslandSessionPatch', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../agentIslandSessionPatch')>(),
  notifyAgentIslandSessionPatch: vi.fn(),
}));
vi.mock('../../../messagePersistBroadcaster.desktop', () => ({ noteSessionClearBoundary: vi.fn() }));
vi.mock('../../../sessionIds', () => ({ resolveBusinessSessionId: (id: string) => id }));
vi.mock('../../../maker-host/claude-transcript-relocation.js', () => ({
  relocateClaudeTranscriptsForSessionMove: vi.fn(async () => ({ persistedSdkSessionId: null })),
}));

import {
  autoRenameSessionTitleInDb,
  broadcastSessionPatched,
  patchSessionMetaInDb,
  persistSessionTitleIfStillDraft,
  renameSessionTitlesInDb,
  setSessionTitlePatchedListener,
  updateSessionInDb,
} from '../sessions';

function createDb(initialTitle = 'New Maker'): void {
  const sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE bot_session_links(session_id TEXT, bot_id TEXT, role TEXT, route_key TEXT);
    CREATE TABLE bot_profiles(id TEXT, status TEXT, hidden_at INTEGER);
    CREATE TABLE task_tags (
      id TEXT PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      name_customized INTEGER NOT NULL DEFAULT 0,
      color TEXT NOT NULL,
      favorite_order INTEGER,
      sort_order INTEGER,
      revision INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE session_task_tags (
      session_id TEXT NOT NULL,
      tag_id TEXT NOT NULL,
      PRIMARY KEY (session_id, tag_id)
    );
    CREATE TABLE plugin_task_requests (
      id TEXT PRIMARY KEY,
      plugin_id TEXT,
      operation TEXT,
      payload TEXT
    );
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY NOT NULL,
      title TEXT NOT NULL DEFAULT 'New Maker',
      title_source TEXT,
      im_channel TEXT,
      working_dir TEXT,
      project_dir TEXT,
      model TEXT NOT NULL DEFAULT 'gpt-5.4',
      scheduled_model_baseline TEXT,
      pending_model_choice TEXT,
      effort TEXT NOT NULL DEFAULT 'high',
      permission_mode TEXT NOT NULL DEFAULT 'ask',
      status TEXT NOT NULL DEFAULT 'active',
      sdk_session_id TEXT,
      total_token_usage INTEGER NOT NULL DEFAULT 0,
      total_cost_usd REAL NOT NULL DEFAULT 0,
      total_cost_usd_is_approximate INTEGER DEFAULT 0,
      total_cost_amount REAL NOT NULL DEFAULT 0,
      total_cost_currency TEXT,
      total_cost_is_approximate INTEGER NOT NULL DEFAULT 0,
      context_tokens INTEGER NOT NULL DEFAULT 0,
      context_window INTEGER NOT NULL DEFAULT 0,
      context_window_runtime INTEGER,
      fast_mode INTEGER NOT NULL DEFAULT 0,
      cleared_at INTEGER,
      pinned_at INTEGER,
      snoozed_until INTEGER,
      snoozed_at INTEGER,
      archived_at INTEGER,
      inbox_handled_at INTEGER,
      hidden_at INTEGER,
      notifications_muted INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      agent_kind TEXT NOT NULL DEFAULT 'codex',
      user_send_at INTEGER,
      last_activity_at INTEGER,
      parent_session_id TEXT,
      forked_at_message_id TEXT,
      worktree_path TEXT,
      source TEXT NOT NULL DEFAULT 'desktop',
      side_chat_promoted INTEGER NOT NULL DEFAULT 0,
      side_chat_close_pending INTEGER NOT NULL DEFAULT 0,
      feishu_open_id TEXT,
      feishu_bot_app_id TEXT,
      used_project_context INTEGER NOT NULL DEFAULT 0,
      extra_dirs TEXT NOT NULL DEFAULT '[]',
      writable_dirs TEXT NOT NULL DEFAULT '[]',
      one_m INTEGER NOT NULL DEFAULT 0,
      workspace_kind TEXT NOT NULL DEFAULT 'project',
      orca_role TEXT,
      remote_host_id TEXT,
      agent_device_id TEXT,
      orca_remote_lead TEXT,
      created_by_session TEXT,
      codex_history_has_product_prompt INTEGER,
      codex_plan_json TEXT,
      im_bot_context_id TEXT,
      im_user_id TEXT,
      im_default_route TEXT,
      summary TEXT,
      provider_id TEXT,
      plan_mode_enabled INTEGER NOT NULL DEFAULT 0,
      active_turn_started_at INTEGER,
      active_turn_pid INTEGER,
      last_turn_ended_at INTEGER,
      list_preview TEXT,
      list_preview_role TEXT,
      list_message_count INTEGER
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      tool_use_id TEXT,
      agent_meta TEXT,
      created_at INTEGER NOT NULL,
      rewind_at INTEGER
    );
  `);
  const now = Date.now();
  sqlite
    .prepare(
      `INSERT INTO sessions (id, title, title_source, working_dir, agent_kind, created_at, updated_at)
       VALUES (?, ?, 'default', '/repo', 'codex', ?, ?)`,
    )
    .run('codex-s1', initialTitle, now, now);
  h.sqlite = sqlite;
  h.db = drizzle(sqlite);
  h.snapshot = { client: { drizzle: h.db }, userId: 'test-user', clientEpoch: 1 };
}

describe('desktop session title persistence -> Codex sync listener (#16538)', () => {
  beforeEach(() => {
    h.ownerCurrent = true;
    createDb('New Maker');
  });

  afterEach(() => {
    setSessionTitlePatchedListener(null);
    h.sqlite?.close();
    h.sqlite = null;
    h.db = null;
  });

  it('notifies title listener after SQLite commit across auto-title, auto-rename, update, patch-meta, and batch-rename', async () => {
    const observed: Array<{ sessionId: string; title: string }> = [];
    setSessionTitlePatchedListener((sessionId, title) => {
      observed.push({ sessionId, title });
    });

    const autoSaved = await persistSessionTitleIfStillDraft('codex-s1', 'Auto Placeholder');
    expect(autoSaved).toBe(true);

    const autoRenamed = await autoRenameSessionTitleInDb('codex-s1', 'Auto Refined Title');
    expect(autoRenamed).toMatchObject({ ok: true, skipped: false, title: 'Auto Refined Title' });

    await updateSessionInDb('codex-s1', { title: 'Manual Update Title' });
    await patchSessionMetaInDb('codex-s1', { title: 'Patched Meta Title' });
    await renameSessionTitlesInDb([{ sessionId: 'codex-s1', title: 'Batch Renamed Title' }], false);

    expect(observed).toEqual([
      { sessionId: 'codex-s1', title: 'Auto Placeholder' },
      { sessionId: 'codex-s1', title: 'Auto Refined Title' },
      { sessionId: 'codex-s1', title: 'Manual Update Title' },
      { sessionId: 'codex-s1', title: 'Patched Meta Title' },
      { sessionId: 'codex-s1', title: 'Batch Renamed Title' },
    ]);

    const [row] = await h.db!.select({ title: sessions.title }).from(sessions).where(eq(sessions.id, 'codex-s1'));
    expect(row?.title).toBe('Batch Renamed Title');
  });

  it('ignores non-title patches, blocks stale owner scope, and never rolls back SQLite if listener throws', async () => {
    const listener = vi.fn(() => {
      throw new Error('Codex title sync failed');
    });
    setSessionTitlePatchedListener(listener);

    broadcastSessionPatched('codex-s1', { pinnedAt: new Date().toISOString() });
    expect(listener).not.toHaveBeenCalled();

    await expect(updateSessionInDb('codex-s1', { title: 'Durable Title' })).resolves.toMatchObject({
      id: 'codex-s1',
      title: 'Durable Title',
    });
    expect(listener).toHaveBeenCalledExactlyOnceWith('codex-s1', 'Durable Title');

    const [row] = await h.db!.select({ title: sessions.title }).from(sessions).where(eq(sessions.id, 'codex-s1'));
    expect(row?.title).toBe('Durable Title');

    listener.mockClear();
    h.ownerCurrent = false;
    broadcastSessionPatched('codex-s1', { title: 'Stale Owner Title' }, {
      ownerStamp: { dataOwnerId: 'old-owner', ownerGeneration: 0 },
    } as never);
    expect(listener).not.toHaveBeenCalled();
  });
});
