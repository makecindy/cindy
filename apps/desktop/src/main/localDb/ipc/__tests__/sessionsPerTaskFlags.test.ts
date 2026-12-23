import Database from 'better-sqlite3';
import os from 'node:os';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { messages, sessions } from '../../schema';

const h = vi.hoisted(() => ({
  db: null as ReturnType<typeof drizzle> | null,
  sqlite: null as InstanceType<typeof import('better-sqlite3')> | null,
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  tapWindowBroadcast: vi.fn(),
  emitSessionCreated: vi.fn(),
  notifyAgentIslandSessionPatch: vi.fn(),
}));

vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir(), once: vi.fn() },
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      h.handlers.set(channel, handler);
    }),
  },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../../../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../client/current', () => {
  const client = {
    get drizzle() { return h.db; },
    exec: async (sql: string, params: unknown[] = []) => { h.sqlite!.prepare(sql).run(...params); },
  };
  return {
    getDbClient: () => client,
    getCurrentDbClientUserId: () => 'test-user',
    getCurrentDbClientSnapshot: () => ({ client, userId: 'test-user', clientEpoch: 1 }),
  };
});
vi.mock('../../dialogueWorkspace', () => ({ ensureDialogueWorkspaceDir: vi.fn() }));
vi.mock('../../../git-context/prRefsStore', () => ({ recomputePrRefsForSession: vi.fn(async () => undefined) }));
vi.mock('../../../imageCacheStore.desktop', () => ({ removeSession: vi.fn(async () => undefined) }));
vi.mock('../recentWorkdirs', () => ({ upsertRecentWorkdir: vi.fn(async () => undefined) }));
vi.mock('../../../device-link/broadcast-tap.js', () => ({
  getSafeDataOwnerPushStamp: vi.fn(() => undefined),
  tapWindowBroadcast: h.tapWindowBroadcast,
}));
vi.mock('../../agentIslandSessionPatch', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../agentIslandSessionPatch')>(),
  notifyAgentIslandSessionPatch: h.notifyAgentIslandSessionPatch,
}));
vi.mock('../sessionCreatedBroadcast', () => ({ emitSessionCreated: h.emitSessionCreated }));
vi.mock('../../../messagePersistBroadcaster.desktop', () => ({ noteSessionClearBoundary: vi.fn() }));
vi.mock('../../../sessionTaskSummary.js', () => ({ backfillPinnedSessionSummaries: vi.fn() }));
vi.mock('../../../security/trustedAppRenderer.js', () => ({ assertTrustedAppRendererEvent: vi.fn(), isTrustedAppRendererWindow: () => true }));

import {
  persistPluginSessionImChannelInDb,
  registerSessionIpc,
  setSessionImChannelInDb,
} from '../sessions';
import { setSessionHidden } from '../sessionHidden';
import {
  isSessionHiddenSync,
  isSessionNotificationsMutedSync,
  noteSessionHidden,
  resetSessionFlagRegistryForTesting,
} from '../../sessionFlagRegistry';

function createDb(): void {
  h.sqlite?.close();
  const sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE orca_teams(id TEXT, lead_session_id TEXT, status TEXT);
    CREATE TABLE orca_workers(session_id TEXT, team_id TEXT);
    CREATE TABLE bot_session_links(session_id TEXT, bot_id TEXT, role TEXT, route_key TEXT);
    CREATE TABLE bot_profiles(id TEXT, status TEXT, hidden_at INTEGER);
    CREATE TABLE task_tags(id TEXT PRIMARY KEY,name TEXT,color TEXT,favorite_order INTEGER,sort_order INTEGER,revision INTEGER,name_customized INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE session_task_tags(session_id TEXT,tag_id TEXT);
    CREATE TABLE plugin_task_requests(id TEXT PRIMARY KEY, plugin_id TEXT, operation TEXT, payload TEXT);
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY NOT NULL,
      title TEXT NOT NULL DEFAULT 'New CCS',
      title_source TEXT,
      im_channel TEXT,
      working_dir TEXT,
      project_dir TEXT,
      model TEXT NOT NULL DEFAULT 'claude-sonnet-4-6',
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
      pinned_at INTEGER, snoozed_until INTEGER, snoozed_at INTEGER, archived_at INTEGER, inbox_handled_at INTEGER,
      hidden_at INTEGER,
      notifications_muted INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      agent_kind TEXT NOT NULL DEFAULT 'cc',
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
      last_turn_inbox_policy TEXT,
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
    INSERT INTO sessions (id, title, status, source, created_at, updated_at) VALUES
      ('visible', 'Visible', 'active', 'desktop', 1, 30),
      ('plugin-visible', 'Plugin visible', 'active', 'plugin', 1, 20),
      ('background', 'Background', 'active', 'plugin', 1, 10),
      ('background-archived', 'Archived background', 'archived', 'plugin', 1, 8),
      ('deleted-bg', 'Deleted', 'deleted', 'plugin', 1, 5);
    UPDATE sessions SET hidden_at = 7 WHERE id IN ('background', 'background-archived', 'deleted-bg');
  `);
  h.sqlite = sqlite;
  h.db = drizzle(sqlite, { schema: { messages, sessions } });
}

async function list(status: unknown = 'active'): Promise<string[]> {
  const handler = h.handlers.get('local-db:sessions:list')!;
  const rows = await handler({}, 100, status, { fresh: true }) as Array<{ id: string }>;
  return rows.map((row) => row.id);
}

function readRow(id: string): { hidden_at: number | null; updated_at: number } {
  return h.sqlite!.prepare('SELECT hidden_at, updated_at FROM sessions WHERE id = ?').get(id) as {
    hidden_at: number | null; updated_at: number;
  };
}

function readMute(id: string): { notifications_muted: number; updated_at: number } {
  return h.sqlite!.prepare('SELECT notifications_muted, updated_at FROM sessions WHERE id = ?').get(id) as {
    notifications_muted: number; updated_at: number;
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  h.handlers.clear();
  createDb();
  resetSessionFlagRegistryForTesting();
  registerSessionIpc();
});

describe('plugin background tasks in the local task list', () => {
  it('omits hidden tasks from every list filter but keeps single-task reads', async () => {
    expect(await list('active')).toEqual(['visible', 'plugin-visible']);
    expect(await list('all')).toEqual(['visible', 'plugin-visible']);
    const row = await h.handlers.get('local-db:sessions:get')!({}, 'background') as { hiddenAt: string | null };
    expect(row.hiddenAt).toBe(new Date(7).toISOString());
    const visible = await h.handlers.get('local-db:sessions:get')!({}, 'visible') as { hiddenAt: string | null };
    expect(visible.hiddenAt).toBeNull();
  });

  it('hides through the shared writer: patch broadcast, island cleanup and sync registry', async () => {
    expect(await setSessionHidden({ sessionId: 'plugin-visible', hidden: true, now: 100 })).toBe(true);
    expect(readRow('plugin-visible')).toEqual({ hidden_at: 100, updated_at: 20 });
    expect(h.tapWindowBroadcast).toHaveBeenCalledWith('local-db:sessions:patched',
      { sessionId: 'plugin-visible', patch: { hiddenAt: new Date(100).toISOString() } });
    expect(h.notifyAgentIslandSessionPatch).toHaveBeenCalledWith('plugin-visible', { hiddenAt: new Date(100).toISOString() });
    expect(h.emitSessionCreated).not.toHaveBeenCalled();
    expect(isSessionHiddenSync('plugin-visible')).toBe(true);
    expect(await list()).toEqual(['visible']);
    expect(await setSessionHidden({ sessionId: 'plugin-visible', hidden: true, now: 200 })).toBe(false);
    expect(h.tapWindowBroadcast).toHaveBeenCalledTimes(1);
  });

  it('reveals by clearing hidden_at, bumping updatedAt and announcing the task like a new one', async () => {
    expect(await setSessionHidden({ sessionId: 'background', hidden: false, now: 500 })).toBe(true);
    expect(readRow('background')).toEqual({ hidden_at: null, updated_at: 500 });
    expect(h.tapWindowBroadcast).toHaveBeenCalledWith('local-db:sessions:patched',
      { sessionId: 'background', patch: { hiddenAt: null, updatedAt: new Date(500).toISOString() } });
    expect(h.emitSessionCreated).toHaveBeenCalledWith('background');
    expect(h.notifyAgentIslandSessionPatch).not.toHaveBeenCalled();
    expect(isSessionHiddenSync('background')).toBe(false);
    expect(await list()).toEqual(['background', 'visible', 'plugin-visible']);
  });

  it('marks includeArchived when revealing an archived background task', async () => {
    expect(await setSessionHidden({ sessionId: 'background-archived', hidden: false, now: 600 })).toBe(true);
    expect(readRow('background-archived')).toEqual({ hidden_at: null, updated_at: 600 });
    expect(h.tapWindowBroadcast).toHaveBeenCalledWith('local-db:sessions:patched', {
      sessionId: 'background-archived',
      patch: { hiddenAt: null, updatedAt: new Date(600).toISOString() },
    });
    expect(h.emitSessionCreated).toHaveBeenCalledWith('background-archived', { includeArchived: true });
    expect(await list('archived')).toEqual(['background-archived']);
  });

  it('never touches deleted tasks and runs the caller check before writing', async () => {
    expect(await setSessionHidden({ sessionId: 'deleted-bg', hidden: false })).toBe(false);
    expect(readRow('deleted-bg').hidden_at).toBe(7);
    await expect(setSessionHidden({ sessionId: 'visible', hidden: true, assertCurrent: () => { throw new Error('changed'); } }))
      .rejects.toThrow('changed');
    expect(readRow('visible').hidden_at).toBeNull();
  });

  it('loads the sync registry from the database for tasks hidden before this process', async () => {
    expect(isSessionHiddenSync('background')).toBe(false);
    await list();
    await vi.waitFor(() => expect(isSessionHiddenSync('background')).toBe(true));
    expect(isSessionHiddenSync('visible')).toBe(false);
  });
});

describe('per-task notification mute (sessions.notifications_muted)', () => {
  const update = (id: string, patch: Record<string, unknown>) =>
    h.handlers.get('local-db:sessions:update')!({}, id, patch);

  it('persists the mute, broadcasts it and keeps the task where it was', async () => {
    const updated = (await update('visible', { notificationsMuted: true })) as {
      notificationsMuted: boolean;
    };

    expect(updated.notificationsMuted).toBe(true);
    expect(readMute('visible')).toEqual({ notifications_muted: 1, updated_at: 30 });
    expect(h.tapWindowBroadcast).toHaveBeenCalledWith('local-db:sessions:patched', {
      sessionId: 'visible',
      patch: { notificationsMuted: true },
    });
    expect(isSessionNotificationsMutedSync('visible')).toBe(true);
    expect(h.notifyAgentIslandSessionPatch).toHaveBeenCalledWith('visible', {
      notificationsMuted: true,
    });
  });

  it('clears the mute and broadcasts the new value to every window', async () => {
    await update('visible', { notificationsMuted: true });
    h.tapWindowBroadcast.mockClear();
    h.notifyAgentIslandSessionPatch.mockClear();

    await update('visible', { notificationsMuted: false });

    expect(readMute('visible')).toEqual({ notifications_muted: 0, updated_at: 30 });
    expect(h.tapWindowBroadcast).toHaveBeenCalledWith('local-db:sessions:patched', {
      sessionId: 'visible',
      patch: { notificationsMuted: false },
    });
    expect(isSessionNotificationsMutedSync('visible')).toBe(false);
    expect(h.notifyAgentIslandSessionPatch).toHaveBeenCalledWith('visible', {
      notificationsMuted: false,
    });
  });

  it('loads mutes set before this process from the database', async () => {
    h.sqlite!.prepare('UPDATE sessions SET notifications_muted = 1 WHERE id = ?').run('plugin-visible');

    await list();

    await vi.waitFor(() => expect(isSessionNotificationsMutedSync('plugin-visible')).toBe(true));
    expect(isSessionNotificationsMutedSync('visible')).toBe(false);
  });

  it('keeps a stored mute when another flag is written while the index is still loading', async () => {
    h.sqlite!.prepare('UPDATE sessions SET notifications_muted = 1 WHERE id = ?').run('plugin-visible');
    expect(isSessionHiddenSync('plugin-visible')).toBe(false);
    noteSessionHidden('plugin-visible', false);

    await list();

    await vi.waitFor(() => expect(isSessionNotificationsMutedSync('plugin-visible')).toBe(true));
  });

  it('rejects a non-boolean mute instead of storing it as true', async () => {
    const before = readMute('visible');
    await expect(update('visible', { notificationsMuted: 'false' })).rejects.toThrow(/notificationsMuted/);

    expect(readMute('visible')).toEqual(before);
    expect(isSessionNotificationsMutedSync('visible')).toBe(false);
  });
});

describe('persisted IM channel provenance (sessions.im_channel)', () => {
  const readImChannel = (id: string) =>
    (h.sqlite!.prepare('SELECT im_channel FROM sessions WHERE id = ?').get(id) as { im_channel: string | null }).im_channel;

  it('persists official hook channel and guards plugin relay channel writes', async () => {
    await setSessionImChannelInDb('visible', ' slack ');
    expect(readImChannel('visible')).toBe('slack');

    h.sqlite!.prepare("UPDATE sessions SET im_channel = 'im' WHERE id = 'plugin-visible'").run();
    expect(await persistPluginSessionImChannelInDb('plugin-visible', ' wechat ')).toBe(true);
    expect(readImChannel('plugin-visible')).toBe('wechat');
    expect(h.tapWindowBroadcast).toHaveBeenCalledWith('local-db:sessions:patched', {
      sessionId: 'plugin-visible',
      patch: { imChannel: 'wechat' },
    });
    expect(await persistPluginSessionImChannelInDb('plugin-visible', 'wechat')).toBe(false);
    expect(await persistPluginSessionImChannelInDb('plugin-visible', 'telegram')).toBe(false);
    expect(readImChannel('plugin-visible')).toBe('wechat');

    h.sqlite!.prepare("UPDATE sessions SET im_channel = NULL WHERE id = 'plugin-visible'").run();
    h.sqlite!.prepare(
      "INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at) VALUES ('m1', 'c1', 'plugin-visible', 'user', '\"hello\"', '{\"sourcePlugin\":{\"pluginId\":\"ordinary\"}}', 10)",
    ).run();
    expect(await persistPluginSessionImChannelInDb('plugin-visible', 'wechat')).toBe(false);
    expect(readImChannel('plugin-visible')).toBeNull();
  });

  it('marks verified non-IM tasks once so later list reads skip the message lookup, and IM writers still win', async () => {
    const insertMessage = h.sqlite!.prepare(
      'INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    insertMessage.run('m-visible', 'c-visible', 'visible', 'user', '"hello"', null, 10);
    insertMessage.run('m-plugin', 'c-plugin', 'plugin-visible', 'user', '"review"', '{"sourcePlugin":{"pluginId":"reviewer"}}', 10);
    h.sqlite!.prepare("INSERT INTO plugin_task_requests (id, plugin_id, operation, payload) VALUES ('plugin-visible', 'reviewer', 'create', '{}')").run();
    h.sqlite!.exec(`
      INSERT INTO sessions (id, title, status, source, created_at, updated_at) VALUES
        ('assistant-only', 'Assistant only', 'active', 'desktop', 1, 29),
        ('legacy-slack', 'Legacy Slack', 'active', 'desktop', 1, 28),
        ('plugin-im', 'Plugin IM', 'active', 'plugin', 1, 27);
      INSERT INTO plugin_task_requests (id, plugin_id, operation, payload) VALUES ('plugin-im', 'relay', 'create', '{"imProject":"chat"}');
    `);
    insertMessage.run('m-assistant', 'c-assistant', 'assistant-only', 'assistant', '"opening"', null, 10);
    insertMessage.run('m-slack', 'c-slack', 'legacy-slack', 'user', '"deploy"', '{"hookSource":{"im":"slack"}}', 10);
    insertMessage.run('m-plugin-im', 'c-plugin-im', 'plugin-im', 'user', '"ping"', null, 10);
    const listChannels = async () => {
      const rows = await h.handlers.get('local-db:sessions:list')!({}, 100, 'active', { fresh: true }) as Array<{ id: string; imChannel?: string }>;
      return Object.fromEntries(rows.map((row) => [row.id, row.imChannel ?? null]));
    };
    const expected = { visible: null, 'plugin-visible': null, 'assistant-only': null, 'legacy-slack': 'slack', 'plugin-im': 'im' };

    expect(await listChannels()).toEqual(expected);
    await vi.waitFor(() => expect(readImChannel('visible')).toBe(''));
    expect(readImChannel('plugin-visible')).toBe('');
    expect(readImChannel('assistant-only')).toBeNull();
    expect(readImChannel('legacy-slack')).toBeNull();
    expect(readImChannel('plugin-im')).toBeNull();

    h.sqlite!.prepare('UPDATE messages SET agent_meta = ? WHERE id = ?').run('{"hookSource":{"im":"slack"}}', 'm-visible');
    expect(await listChannels()).toEqual(expected);

    expect(await persistPluginSessionImChannelInDb('plugin-visible', 'wechat')).toBe(false);
    expect(readImChannel('plugin-visible')).toBe('');
    await setSessionImChannelInDb('visible', 'telegram');
    expect(await listChannels()).toEqual({ ...expected, visible: 'telegram' });

    h.sqlite!.prepare("UPDATE plugin_task_requests SET payload = ? WHERE id = 'plugin-visible'").run('{"imProject":"chat"}');
    expect(await listChannels()).toEqual({ ...expected, visible: 'telegram', 'plugin-visible': 'im' });
    expect(readImChannel('plugin-visible')).toBe('');
  });
});
