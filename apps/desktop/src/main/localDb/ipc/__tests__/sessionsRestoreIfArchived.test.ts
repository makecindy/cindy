import { providerShareGuestPeer } from '@cindy/device-link';
import Database from 'better-sqlite3';
import os from 'node:os';
import path from 'node:path';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { messages, sessions } from '../../schema';
import * as trustedRenderer from '../../../security/trustedAppRenderer.js';
import * as previews from '../../../../shared/markdownPreviewText.js';
import { readRecentMainLoopOperations } from '../../../diagnostics/eventLoopLagMonitorCore.js';
import type { SessionRouteLock } from '../../sessionRouteLock';

type SessionRouteLockMock = SessionRouteLock &
  MockInstance<(sessionId: string, task: () => Promise<unknown>) => Promise<unknown>>;

const h = vi.hoisted(() => ({
  db: null as ReturnType<typeof drizzle> | null,
  sqlite: null as InstanceType<typeof import('better-sqlite3')> | null,
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  listPluginSessionStatuses: vi.fn<typeof import('../../../maker-ipc/pluginObserveTasks.js').listPluginSessionStatuses>(),
  tapWindowBroadcast: vi.fn(),
  captureOwner: false,
  ownerCurrent: true,
  flipOwnerOnAskCard: false,
  resourceLock: vi.fn(async (_resources: readonly string[], task: () => Promise<unknown>) => task()),
  routeLock: vi.fn(async <T>(_sessionId: string, task: () => Promise<T>): Promise<T> =>
    task(),
  ) as SessionRouteLockMock,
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
vi.mock('../../client/current', () => ({
  getDbClient: () => ({ drizzle: h.db }),
  getCurrentDbClientUserId: () => 'test-user',
}));
vi.mock('../../dialogueWorkspace', () => ({ ensureDialogueWorkspaceDir: vi.fn() }));
vi.mock('../../../git-context/prRefsStore', () => ({
  recomputePrRefsForSession: vi.fn(async () => undefined),
}));
vi.mock('../../../imageCacheStore.desktop', () => ({ removeSession: vi.fn(async () => undefined) }));
vi.mock('../recentWorkdirs', () => ({ upsertRecentWorkdir: vi.fn(async () => undefined) }));
vi.mock('../../../device-link/broadcast-tap.js', () => ({
  captureDataOwnerBroadcastScope: () => h.captureOwner
    ? { ownerStamp: { dataOwnerId: 'test-user', generation: 1 } }
    : null,
  isDataOwnerBroadcastScopeCurrent: () => h.ownerCurrent,
  getSafeDataOwnerPushStamp: vi.fn(() => undefined),
  tapWindowBroadcast: h.tapWindowBroadcast,
}));
vi.mock('../../agentIslandSessionPatch', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../agentIslandSessionPatch')>(),
  notifyAgentIslandSessionPatch: vi.fn(),
}));
vi.mock('../../../messagePersistBroadcaster.desktop', () => ({ noteSessionClearBoundary: vi.fn() }));
vi.mock('../../../sessionIds', () => ({ resolveBusinessSessionId: (id: string) => id }));
vi.mock('../../../worktree/resourceLock', () => ({
  physicalWorktreeKey: async (value: string) => value,
  withWorktreeResourceLocks: h.resourceLock,
}));
vi.mock('../../../worktree/recycleEvents', () => ({ notifyWorktreeRecycleOpportunity: vi.fn() }));
vi.mock('../../../../shared/interruptedTurn', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../../shared/interruptedTurn')>();
  return {
    ...original,
    interruptedAskCardState: (content: Parameters<typeof original.interruptedAskCardState>[0]) => {
      if (h.flipOwnerOnAskCard) h.ownerCurrent = false;
      return original.interruptedAskCardState(content);
    },
  };
});

import { registerSessionIpc } from '../sessions';
import { setSessionRouteLockImplementation } from '../../sessionRouteLock';
import { setSessionRestoreObserver } from '../../sessionRestoreRetention';
import { getDbClient } from '../../client/current';
import { selectSessionsByIds, selectSessionWithCount, selectSessionListRows, flattenSessionReadRow } from '../../sessionQueries';
import { createDrizzleProxy } from '../../client/drizzleProxy';
import type { DbTransport } from '../../client/DbTransport';

type ExpectedIdentity = {
  workingDir: string | null;
  workspaceKind: 'project' | 'dialogue';
  remoteHostId: string | null;
};

const ORIGINAL_IDENTITY: ExpectedIdentity = {
  workingDir: '/repo/project',
  workspaceKind: 'project',
  remoteHostId: null,
};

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
    INSERT INTO sessions (
      id, working_dir, workspace_kind, remote_host_id, status, created_at, updated_at
    ) VALUES ('target', '/repo/project', 'project', NULL, 'archived', 1, 1);
  `);
  h.sqlite = sqlite;
  h.db = drizzle(sqlite, { schema: { messages, sessions } });
}

async function restore(
  id = 'target',
  expected: ExpectedIdentity = ORIGINAL_IDENTITY,
): Promise<unknown> {
  const handler = h.handlers.get('local-db:sessions:restore-if-archived');
  if (!handler) throw new Error('restore-if-archived handler not registered');
  return handler({}, id, expected);
}

function readStatus(): string {
  return (
    h.sqlite!.prepare('SELECT status FROM sessions WHERE id = ?').get('target') as {
      status: string;
    }
  ).status;
}

beforeEach(() => {
  vi.clearAllMocks();
  h.captureOwner = false;
  h.ownerCurrent = true;
  h.flipOwnerOnAskCard = false;
  h.routeLock.mockImplementation(async (_sessionId, task) => task());
  h.resourceLock.mockImplementation(async (_resources, task) => task());
  h.handlers.clear();
  createDb();
  setSessionRouteLockImplementation(h.routeLock);
  registerSessionIpc(undefined, { readSessionStatuses: h.listPluginSessionStatuses });
});

afterEach(() => {
  setSessionRestoreObserver(null);
  setSessionRouteLockImplementation(null);
});

describe('local-db:sessions:restore-if-archived', () => {
  it('waits for restore retention to be saved before making the task active', async () => {
    let entered!: () => void;
    const saving = new Promise<void>((resolve) => { entered = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    setSessionRestoreObserver(async (ids, db) => {
      expect(ids).toEqual(['target']);
      expect(db).toBe(h.db);
      entered();
      await gate;
    });
    const restoring = restore();
    try {
      expect(await Promise.race([
        saving.then(() => 'saving'),
        restoring.then(() => 'restored'),
      ])).toBe('saving');
      expect(readStatus()).toBe('archived');
      expect(h.tapWindowBroadcast).not.toHaveBeenCalled();
    } finally {
      release();
      await restoring;
    }
    expect(readStatus()).toBe('active');
  });

  it('keeps the task archived if saving restore retention fails', async () => {
    setSessionRestoreObserver(async () => { throw new Error('RETENTION_WRITE_FAILED'); });

    await expect(restore()).rejects.toThrow('[PRECONDITION_FAILED]');
    expect(readStatus()).toBe('archived');
    expect(h.tapWindowBroadcast).not.toHaveBeenCalled();
  });

  it('keeps the task archived if the owner changes while saving restore retention', async () => {
    h.captureOwner = true;
    setSessionRestoreObserver(async () => { h.ownerCurrent = false; });

    await expect(restore()).resolves.toBeNull();
    expect(readStatus()).toBe('archived');
    expect(h.tapWindowBroadcast).not.toHaveBeenCalled();
  });

  function managedIdentity(): ExpectedIdentity {
    const root = path.join(os.tmpdir(), 'cindy-restore-lock-fixture', '.cindy-worktrees', 'work');
    const workingDir = path.join(root, 'src');
    h.sqlite!.prepare('UPDATE sessions SET working_dir = ?, worktree_path = ? WHERE id = ?')
      .run(workingDir, root, 'target');
    return { ...ORIGINAL_IDENTITY, workingDir };
  }

  it('waits for a recycler holding the physical worktree lock before making the task active', async () => {
    const identity = managedIdentity();
    let acquired!: () => void;
    const waiting = new Promise<void>((resolve) => { acquired = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    h.resourceLock.mockImplementationOnce(async (_resources, task) => {
      acquired();
      await gate;
      return task();
    });

    const restoring = restore('target', identity);
    await waiting;
    expect(readStatus()).toBe('archived');
    expect(h.tapWindowBroadcast).not.toHaveBeenCalled();
    expect(h.resourceLock).toHaveBeenCalledWith(
      expect.arrayContaining([path.dirname(identity.workingDir!)]), expect.any(Function),
    );
    release();
    await expect(restoring).resolves.toMatchObject({ status: 'active' });
  });

  it('publishes active status before a later recycler can enter the resource lock', async () => {
    const identity = managedIdentity();
    let entered!: () => void;
    const waiting = new Promise<void>((resolve) => { entered = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let tail = Promise.resolve<unknown>(undefined);
    h.resourceLock.mockImplementation((_resources, task) => {
      const next = tail.then(task);
      tail = next;
      return next;
    });
    const blocker = h.resourceLock([], async () => { entered(); await gate; });
    await waiting;
    const restoring = restore('target', identity);
    await vi.waitFor(() => expect(h.resourceLock).toHaveBeenCalledTimes(2));
    const canRecycle = h.resourceLock([], async () => readStatus() === 'archived');
    release();
    await blocker;
    await expect(restoring).resolves.toMatchObject({ status: 'active' });
    await expect(canRecycle).resolves.toBe(false);
  });

  it.each([
    { agentKind: 'cc', providerId: null },
    { agentKind: 'acp', providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy' },
  ])('restores when archived status and the full project identity still match ($agentKind)', async ({ agentKind, providerId }) => {
    h.sqlite!.prepare("UPDATE sessions SET agent_kind = ?, sdk_session_id = 'native-history', provider_id = ?, last_turn_inbox_policy = 'silent' WHERE id = 'target'")
      .run(agentKind, providerId);
    const updated = (await restore()) as {
      id: string;
      status: string;
      agentKind: string;
      sdkSessionId: string;
      providerId: string | null;
    };

    expect(updated).toMatchObject({
      id: 'target',
      status: 'active',
      agentKind,
      sdkSessionId: 'native-history',
      providerId,
    });
    expect(readStatus()).toBe('active');
    expect(h.sqlite!.prepare("SELECT sdk_session_id, provider_id, last_turn_inbox_policy FROM sessions WHERE id = 'target'").get())
      .toEqual({ sdk_session_id: 'native-history', provider_id: providerId, last_turn_inbox_policy: null });
    expect(h.tapWindowBroadcast).toHaveBeenCalledWith('local-db:sessions:patched', {
      sessionId: 'target',
      patch: { status: 'active', archivedAt: null, snoozedUntil: null, snoozedAt: null, lastTurnInboxPolicy: null },
    });
  });

  it('waits for the shared task route lock before restoring', async () => {
    let markWaiting!: () => void;
    const waiting = new Promise<void>((resolve) => {
      markWaiting = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.routeLock.mockImplementationOnce(async (_sessionId, task) => {
      markWaiting();
      await gate;
      return task();
    });

    const restoring = restore();
    await waiting;
    expect(readStatus()).toBe('archived');
    release();

    await expect(restoring).resolves.toMatchObject({ status: 'active' });
    expect(h.routeLock).toHaveBeenCalledWith('target', expect.any(Function));
  });

  it.each(['active', 'deleted'])('does not overwrite a newer %s status', async (status) => {
    h.sqlite!.prepare('UPDATE sessions SET status = ? WHERE id = ?').run(status, 'target');

    await expect(restore()).resolves.toBeNull();
    expect(readStatus()).toBe(status);
    expect(h.tapWindowBroadcast).not.toHaveBeenCalled();
  });

  it.each([
    ['workingDir', "UPDATE sessions SET working_dir = '/repo/other' WHERE id = 'target'"],
    ['workspaceKind', "UPDATE sessions SET workspace_kind = 'dialogue' WHERE id = 'target'"],
    ['remoteHostId', "UPDATE sessions SET remote_host_id = 'host-2' WHERE id = 'target'"],
  ])('does not restore after %s changes during confirmation', async (_field, sql) => {
    h.sqlite!.exec(sql);

    await expect(restore()).resolves.toBeNull();
    expect(readStatus()).toBe('archived');
    expect(h.tapWindowBroadcast).not.toHaveBeenCalled();
  });

  it('throws NOT_FOUND when the session no longer exists', async () => {
    await expect(restore('missing')).rejects.toThrow('[NOT_FOUND]');
  });

  it('does not restore Bot history through the ordinary task lifecycle', async () => {
    h.sqlite!.prepare("UPDATE sessions SET source = 'bot' WHERE id = 'target'").run();

    await expect(restore()).rejects.toThrow(/Bot task lifecycle/);
    expect(readStatus()).toBe('archived');
    expect(h.tapWindowBroadcast).not.toHaveBeenCalled();
  });
});

describe('bounded reconciliation read', () => {
  it.each(['native', 'worker-proxy'])('correlates uncached projections to the outer session through %s', async (mode) => {
    h.sqlite!.exec(`
      CREATE INDEX idx_messages_session_created ON messages(session_id, created_at);
      INSERT INTO sessions (id, created_at, updated_at) VALUES ('other', 1, 1), ('empty', 1, 1);
      UPDATE sessions SET cleared_at = 2 WHERE id = 'target';
      INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at, rewind_at) VALUES
        ('old', 'old', 'target', 'user', '{"text":"cleared"}', NULL, 1, NULL),
        ('user', 'user', 'target', 'user', '{"text":"question"}', NULL, 3, NULL),
        ('answer', 'answer', 'target', 'assistant', '"answer"', NULL, 4, NULL),
        ('resume', 'resume', 'target', 'user', '{"text":"continue"}', '{"autoResume":true}', 5, NULL),
        ('rewound', 'rewound', 'target', 'assistant', '"rewound"', NULL, 6, 7),
        ('other', 'other', 'other', 'assistant', '"another session"', NULL, 8, NULL);
    `);
    const plans: string[] = [];
    const transport = {
      async send(_op: string, args: { sql: string; params: unknown[] }) {
        plans.push(...(h.sqlite!.prepare(`EXPLAIN QUERY PLAN ${args.sql}`).all(...args.params) as { detail: string }[])
          .map((row) => row.detail));
        return h.sqlite!.prepare(args.sql).raw().all(...args.params);
      },
    } as unknown as DbTransport;
    const db = mode === 'native' ? getDbClient().drizzle : createDrizzleProxy(transport);
    const single = await selectSessionWithCount(db, 'target');
    expect(single).toMatchObject({ messageCount: 5, latestMessageExtract: 'answer', latestMessageRole: 'assistant' });
    const batch = await selectSessionsByIds(db, ['target', 'empty']);
    expect(batch[0]).toEqual(single);
    expect(batch[1]).toMatchObject({ messageCount: 0, latestMessageExtract: null, latestMessageRole: null });
    const list = (await selectSessionListRows(db, undefined, 20)).map(flattenSessionReadRow);
    expect(list.find((row) => row.id === 'target')).toEqual(single);
    if (mode === 'worker-proxy') {
      expect(plans.some((plan) => /SEARCH m USING (?:COVERING )?INDEX idx_messages_session_created/.test(plan))).toBe(true);
      expect(plans.some((plan) => /SCAN m\b/.test(plan))).toBe(false);
    }
    h.sqlite!.prepare("UPDATE sessions SET cleared_at = 10 WHERE id = 'target'").run();
    expect(await selectSessionWithCount(db, 'target')).toMatchObject({ messageCount: 5, latestMessageExtract: null, latestMessageRole: null });
  });

  it('shares exact database projection across single, batch and list reads without retaining stale results', async () => {
    const db = getDbClient().drizzle;
    const select = vi.spyOn(db, 'select');
    const batch = await selectSessionsByIds(db, ['target', 'missing', 'target']);
    expect(select).toHaveBeenCalledTimes(1);
    expect(batch).toHaveLength(1);
    expect(await selectSessionWithCount(db, 'target')).toEqual(batch[0]);
    expect((await selectSessionListRows(db, undefined, 20)).map(flattenSessionReadRow)).toEqual(batch);
    h.sqlite!.prepare("UPDATE sessions SET title = 'fresh title' WHERE id = 'target'").run();
    expect((await selectSessionsByIds(db, ['target']))[0].title).toBe('fresh title');
    select.mockRestore();
  });

  it('does not query for empty input and bounds larger internal reads', async () => {
    const db = getDbClient().drizzle;
    const select = vi.spyOn(db, 'select');
    expect(await selectSessionsByIds(db, [])).toEqual([]);
    expect(select).not.toHaveBeenCalled();
    expect(await selectSessionsByIds(db, Array.from({ length: 600 }, (_, i) => `missing-${i}`))).toEqual([]);
    expect(select).toHaveBeenCalledTimes(3);
    select.mockRestore();
  });

  it('returns the same projection as GET, deduplicates ids and omits missing rows', async () => {
    const { runDeviceLinkInvokeContext } = await import('../../../device-link/invoke-context.js');
    const get = h.handlers.get('local-db:sessions:get')!;
    const batch = h.handlers.get('local-db:sessions:get-many')!;
    const { turnElapsedMs, ...expected } = await get({}, 'target') as Record<string, unknown>;
    expect(turnElapsedMs).toBeNull();
    const result = await runDeviceLinkInvokeContext({ controllerDeviceId: 'phone', channel: 'local-db:sessions:get-many' },
      () => batch({}, ['target', 'missing', 'target']));
    expect(result).toEqual([expected]);
    h.sqlite!.prepare("UPDATE sessions SET cleared_at = 100 WHERE id = 'target'").run();
    const afterClear = await runDeviceLinkInvokeContext({ controllerDeviceId: 'phone', channel: 'local-db:sessions:get-many' },
      () => batch({}, ['target'])) as Array<Record<string, unknown>>;
    expect(afterClear[0]).toHaveProperty('runtimeLastRouteChange', null);
  });
  it('reads tagged batches of up to 200 ids over an account-owned link without querying previews', async () => {
    const { runDeviceLinkInvokeContext } = await import('../../../device-link/invoke-context.js');
    const channel = 'local-db:sessions:get-many';
    const batch = h.handlers.get(channel)!;
    const read = (ids: string[], controllerDeviceId = 'desktop') => runDeviceLinkInvokeContext({ controllerDeviceId, channel },
      () => batch({}, { projection: 'sidebar-status', ids }));
    const sessions = [{ id: 'target', status: 'awaiting' as const }];
    h.listPluginSessionStatuses.mockResolvedValueOnce(sessions);
    const select = vi.spyOn(getDbClient().drizzle, 'select');
    try {
      await expect(read(['target', ...Array<string>(199).fill('missing')])).resolves.toEqual({ sessions });
      await expect(read(Array<string>(201).fill('target'))).rejects.toThrow('[INVALID_PARAMS]');
      await expect(read(['target'], providerShareGuestPeer('share', 'member', 'desktop'))).rejects.toThrow('[PERMISSION_DENIED]');
      expect(h.listPluginSessionStatuses).toHaveBeenCalledExactlyOnceWith(['target', 'missing']);
      expect(select).not.toHaveBeenCalled();
    } finally {
      select.mockRestore();
    }
  });

  it('returns no running elapsed time for a deleted task with an unmatched start', async () => {
    const get = h.handlers.get('local-db:sessions:get')!;
    h.sqlite!.prepare("UPDATE sessions SET status = 'deleted', active_turn_started_at = 301, last_turn_ended_at = 300 WHERE id = 'target'").run();
    expect(await get({}, 'target')).toMatchObject({ status: 'deleted', turnElapsedMs: null });
  });

  it('rejects untrusted local callers and oversized remote batches before querying', async () => {
    const { runDeviceLinkInvokeContext } = await import('../../../device-link/invoke-context.js');
    const batch = h.handlers.get('local-db:sessions:get-many')!;
    await expect(batch({}, ['target'])).rejects.toThrow();
    await expect(runDeviceLinkInvokeContext({ controllerDeviceId: 'phone', channel: 'local-db:sessions:get-many' },
      () => batch({}, Array.from({ length: 33 }, () => 'target')))).rejects.toThrow('INVALID_PARAMS');
  });
});

describe('large session list recovery', () => {
  it('lets pending callbacks run while formatting cold previews after the list query', async () => {
    const insert = h.sqlite!.prepare(`INSERT INTO sessions
      (id, status, source, created_at, updated_at, list_preview, list_preview_role, list_message_count, im_channel)
      VALUES (?, ?, 'desktop', 1, ?, ?, 'assistant', 1, '')`);
    for (let i = 0; i < 1037; i++) {
      insert.run(`restore-${i}`, i < 1000 ? 'active' : 'archived', i + 2,
        `**Task ${i}**\n\n| File | Status |\n| --- | --- |\n` + '| src/main.ts | **Ready** |\n'.repeat(15));
    }
    const list = h.handlers.get('local-db:sessions:list')!;
    const render = previews.markdownPreviewText;
    let formatted = 0;
    let atCallback = 0;
    let operations: string[] = [];
    const spy = vi.spyOn(previews, 'markdownPreviewText').mockImplementation((text, options) => {
      if (++formatted === 1) setImmediate(() => {
        atCallback = formatted;
        operations = readRecentMainLoopOperations();
      });
      return render(text, options);
    });
    try {
      const active = await list({}, 1000, 'active') as Array<{ preview: string }>;
      expect(active).toHaveLength(1000);
      expect(active[0].preview).toContain('Task 999');
      expect(active[999].preview).toContain('Task 0');
      expect(formatted).toBe(1000);
      expect(atCallback).toBeGreaterThan(0);
      expect(atCallback).toBeLessThan(formatted);
      expect(operations).toContain('sessions:list:preview');
      expect(await list({}, 1000, 'archived')).toHaveLength(38);
    } finally {
      spy.mockRestore();
    }
  });

  it.each(['refresh', 'shared', 'cached', 'page'])('keeps a mute written during preview preparation (%s)', async mode => {
    const { runDeviceLinkInvokeContext } = await import('../../../device-link/invoke-context.js');
    const insert = h.sqlite!.prepare(`INSERT INTO sessions
      (id, created_at, updated_at, list_preview, list_preview_role, list_message_count, im_channel)
      VALUES (?, 1, ?, ?, 'assistant', 1, '')`);
    for (let i = 0; i < 200; i++) insert.run(`task-${i}`, i, `**${mode} ${i}**`);
    const channel = 'local-db:sessions:list';
    const list = h.handlers.get(channel)!;
    const update = h.handlers.get('local-db:sessions:update')!;
    type Row = { id: string; notificationsMuted: boolean };
    const read = async (): Promise<Row[]> => {
      if (mode !== 'page') return await list({}, 200, 'active', { fresh: mode === 'refresh' }) as Row[];
      const result = await runDeviceLinkInvokeContext({ controllerDeviceId: 'phone', channel }, () =>
        list({}, 200, 'active', { taskPage: true })) as { sessions: Row[] };
      return result.sessions;
    };
    const mute = async () => {
      await update({}, 'task-100', { notificationsMuted: true });
      return read();
    };
    let afterWrite: Promise<Row[]> | undefined;
    const scheduleWrite = () => setImmediate(() => { afterWrite = mute(); });
    if (mode === 'cached') {
      await read();
      scheduleWrite();
    }
    const render = previews.markdownPreviewText;
    const spy = vi.spyOn(previews, 'markdownPreviewText').mockImplementationOnce((text, options) => {
      if (mode !== 'cached') scheduleWrite();
      return render(text, options);
    });
    try {
      const initial = await read();
      expect(afterWrite).toBeDefined();
      const next = await afterWrite!;
      expect([initial, next].map(rows => rows.find(row => row.id === 'task-100')?.notificationsMuted))
        .toEqual([true, true]);
    } finally {
      spy.mockRestore();
    }
  });

  it('rejects a stale owner during cold preview backfill on a remote page', async () => {
    const { runDeviceLinkInvokeContext } = await import('../../../device-link/invoke-context.js');
    h.captureOwner = true;
    const insert = h.sqlite!.prepare("INSERT INTO sessions (id, created_at, updated_at) VALUES (?, 1, ?)");
    const message = h.sqlite!.prepare("INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, 'assistant', ?, 2)");
    for (let i = 0; i < 200; i++) {
      const id = `remote-${i}`;
      insert.run(id, i);
      message.run(id, id, id, JSON.stringify(`**Remote task ${i}**`));
    }
    const render = previews.markdownPreviewText;
    const spy = vi.spyOn(previews, 'markdownPreviewText').mockImplementationOnce((text, options) => {
      setImmediate(() => { h.ownerCurrent = false; });
      return render(text, options);
    });
    try {
      const channel = 'local-db:sessions:list';
      await expect(runDeviceLinkInvokeContext({ controllerDeviceId: 'phone', channel }, () =>
        h.handlers.get(channel)!({}, 200, 'active', { taskPage: true }))).rejects.toThrow('PRECONDITION_FAILED');
    } finally {
      spy.mockRestore();
    }
  });
});

describe('account device task pages', () => {
  async function page(options: Record<string, unknown>, controllerDeviceId = 'phone', limit = 200) {
    const { runDeviceLinkInvokeContext } = await import('../../../device-link/invoke-context.js');
    const channel = 'local-db:sessions:list';
    return runDeviceLinkInvokeContext({ controllerDeviceId, channel }, () =>
      h.handlers.get(channel)!({}, limit, 'active', { fresh: true, taskPage: true, ...options })) as Promise<{
        sessions: Array<{ id: string; updatedAt: string }>;
        nextCursor: { id: string; updatedAt: number } | null;
      }>;
  }

  it('continues across tied timestamps without skipping rows or using an appended pin as the cursor', async () => {
    const insert = h.sqlite!.prepare("INSERT INTO sessions (id,status,source,created_at,updated_at,list_preview,list_message_count,pinned_at) VALUES (?,'active','desktop',1,?,'cached',0,?)");
    const ids = Array.from({ length: 1001 }, (_, n) => `task-${String(n).padStart(4, '0')}`);
    for (const [index, id] of ids.entries()) insert.run(id, Math.floor(index / 11), null);
    insert.run('pin-old', 0, 50);
    insert.run('pin-new', 1000, 51);
    h.sqlite!.prepare("INSERT INTO sessions (id,status,source,created_at,updated_at) VALUES ('hidden','active','bot',1,2000)").run();
    let result = await page({ includePinned: true });
    expect(result.sessions.map(row => row.id)).toEqual([...ids.slice(-200).reverse(), 'pin-new', 'pin-old']);
    expect(result.nextCursor).toEqual({ id: 'task-0801', updatedAt: Math.floor(801 / 11) });
    const rest: string[] = [];
    for (let index = 0; index < 5; index++) {
      expect(result.nextCursor).not.toBeNull();
      result = await page({ before: result.nextCursor });
      rest.push(...result.sessions.map(row => row.id));
    }
    expect(rest).toEqual(ids.slice(0, -200).reverse());
    expect(result.nextCursor).toBeNull();
    const legacy = await page({ taskPage: false, includePinned: true });
    expect(Array.isArray(legacy)).toBe(true);
    expect(legacy).toHaveLength(201);
  });

  it('uses visible rows to decide whether a full page is the last one', async () => {
    const { setRemoteBotSessionLookup } = await import('../../../device-link/remoteBotSessionBoundary.js');
    const insert = h.sqlite!.prepare("INSERT INTO sessions (id,status,source,created_at,updated_at) VALUES (?,'active','desktop',1,?)");
    for (let n = 0; n < 7; n++) insert.run('row-' + n, n);
    setRemoteBotSessionLookup(async id => ['row-4', 'row-5', 'row-6'].includes(id) ? 'hidden' : 'ordinary');
    try {
      const first = await page({ includePinned: true }, 'phone', 2);
      expect(first.sessions.map(row => row.id)).toEqual(['row-3', 'row-2']);
      expect(first.nextCursor).toEqual({ id: 'row-2', updatedAt: 2 });
      const last = await page({ before: first.nextCursor }, 'phone', 2);
      expect(last.sessions.map(row => row.id)).toEqual(['row-1', 'row-0']);
      expect(last.nextCursor).toBeNull();
    } finally {
      setRemoteBotSessionLookup(null);
    }
  });

  it('does not return a page after a change of account while checking visibility', async () => {
    const { setRemoteBotSessionLookup } = await import('../../../device-link/remoteBotSessionBoundary.js');
    h.captureOwner = true;
    h.sqlite!.prepare("INSERT INTO sessions (id,status,source,created_at,updated_at) VALUES ('visible','active','desktop',1,2)").run();
    setRemoteBotSessionLookup(async () => {
      h.ownerCurrent = false;
      return 'ordinary';
    });
    try {
      await expect(page({ includePinned: true })).rejects.toThrow('PRECONDITION_FAILED');
    } finally {
      setRemoteBotSessionLookup(null);
    }
  });

  it('does not enable scoped peers, untrusted callers, ID lookups, or malformed cursors', async ({ onTestFinished }) => {
    vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', '');
    vi.stubGlobal('MAIN_WINDOW_VITE_NAME', 'main_window');
    onTestFinished(() => { vi.unstubAllGlobals(); });
    const before = { updatedAt: 1, id: 'target' };
    await expect(page({ before }, providerShareGuestPeer('share', 'member', 'desktop'))).rejects.toThrow('PERMISSION_DENIED');
    await expect(page({ before, taskPage: false })).rejects.toThrow('PERMISSION_DENIED');
    await expect(page({ ids: ['target'] })).rejects.toThrow('PERMISSION_DENIED');
    await expect(page({ usageHistory: true })).rejects.toThrow('PERMISSION_DENIED');
    await expect(h.handlers.get('local-db:sessions:list')!({}, 200, 'active', { taskPage: true, before })).rejects.toThrow('PERMISSION_DENIED');
    for (const options of [{ before, includePinned: true }, { before: {} }, { before: { id: '', updatedAt: 1 } }, { before: { id: 'target', updatedAt: -1 } }]) {
      await expect(page(options)).rejects.toThrow('INVALID_PARAMS');
    }
  });
});

describe('exact-subset task pagination', () => {
  it('selects newest responsible rows before limiting and preserves stable tied-time continuation', async () => {
    const trust = vi.spyOn(trustedRenderer, 'assertTrustedAppRendererEvent').mockImplementation(() => {});
    try {
      const insert = h.sqlite!.prepare("INSERT INTO sessions (id,status,source,created_at,updated_at,list_preview,list_message_count) VALUES (?,'archived','desktop',1,?,'cached',0)");
      const ids = Array.from({ length: 205 }, (_, n) => `owned-${String(n).padStart(3, '0')}`);
      for (let n = 0; n < ids.length; n++) insert.run(ids[n], Math.floor(n / 3));
      insert.run('unrelated', 1000);
      h.sqlite!.prepare("INSERT INTO sessions (id,status,source,created_at,updated_at) VALUES ('hidden','archived','bot',1,2000),('active','active','desktop',1,3000)").run();
      const list = h.handlers.get('local-db:sessions:list')!;
      const wanted = [...ids, 'hidden', 'active'];
      const first = await list({}, 200, 'archived', { ids: wanted, fresh: true }) as Array<{id: string; updatedAt: string}>;
      expect(first.map(row => row.id)).toEqual(ids.slice(5).reverse());
      const tail = first.at(-1)!;
      const second = await list({}, 200, 'archived', { ids: wanted, fresh: true, before: { id: tail.id, updatedAt: Date.parse(tail.updatedAt) } }) as Array<{id: string}>;
      expect(second.map(row => row.id)).toEqual(ids.slice(0, 5).reverse());
      expect(await list({}, 200, 'archived', { ids: [] })).toEqual([]);
      for (const options of [{ ids: ['target'], includePinned: true }, { ids: [123] }, { ids: ['x'.repeat(257)] }, { ids: Array(10001).fill('target') }]) {
        await expect(list({}, 200, 'archived', options)).rejects.toThrow('INVALID_PARAMS');
      }
    } finally { trust.mockRestore(); }
  });
  it('rejects remote and untrusted exact-subset calls rather than broadening discovery', async () => {
    const list = h.handlers.get('local-db:sessions:list')!;
    await expect(list({}, 200, 'archived', { ids: ['target'] })).rejects.toThrow();
    const { runDeviceLinkInvokeContext } = await import('../../../device-link/invoke-context.js');
    await expect(runDeviceLinkInvokeContext({ controllerDeviceId: 'phone', channel: 'local-db:sessions:list' },
      () => list({}, 200, 'archived', { ids: ['target'] }))).rejects.toThrow();
  });
});

describe('interrupted awaiting answer marker', () => {
  it('sends the marker for task pages and legacy lists only to unanswered blocking questions', async () => {
    const { runDeviceLinkInvokeContext } = await import('../../../device-link/invoke-context.js');
    const { getSessionInterruptionBootAt } = await import('../../sessionInterruptionBoot.js');
    const channel = 'local-db:sessions:list';
    const startedAt = getSessionInterruptionBootAt() - 10_000;
    const insertSession = h.sqlite!.prepare(`INSERT INTO sessions
      (id, status, source, active_turn_started_at, last_turn_ended_at, created_at, updated_at, list_preview, list_message_count)
      VALUES (?, 'active', 'desktop', ?, ?, 1, ?, '', 0)`);
    for (const id of ['asking', 'plain', 'answered', 'new-turn']) {
      insertSession.run(id, startedAt, startedAt - 100, startedAt);
    }
    const insertMessage = h.sqlite!.prepare(`INSERT INTO messages
      (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)`);
    insertMessage.run('ask', 'ask', 'asking', 'ask_user', JSON.stringify({ status: 'pending', requestId: 'r' }), startedAt + 10);
    insertMessage.run('plain-msg', 'plain-msg', 'plain', 'tool_use', JSON.stringify({ toolName: 'Bash', input: {} }), startedAt + 10);
    insertMessage.run('answered-msg', 'answered-msg', 'answered', 'ask_user', JSON.stringify({ status: 'answered', requestId: 'r' }), startedAt + 10);
    insertMessage.run('new-turn-msg', 'new-turn-msg', 'new-turn', 'ask_user', JSON.stringify({ status: 'pending', requestId: 'r' }), startedAt + 20);
    h.sqlite!.prepare('UPDATE sessions SET active_turn_started_at = ? WHERE id = ?').run(getSessionInterruptionBootAt() + 60_000, 'new-turn');
    const page = await runDeviceLinkInvokeContext({ controllerDeviceId: 'phone', channel }, () =>
      h.handlers.get(channel)!({}, 50, 'active', { taskPage: true })) as { sessions: Array<Record<string, unknown>> };
    const legacy = await runDeviceLinkInvokeContext({ controllerDeviceId: 'phone', channel }, () =>
      h.handlers.get(channel)!({}, 50, 'active')) as Array<Record<string, unknown>>;
    for (const rows of [page.sessions, legacy]) {
      const byId = new Map(rows.map((row) => [row.id, row]));
      expect(byId.get('asking')).toMatchObject({ interruptedTurnStartedAt: startedAt, interruptedAwaitingAnswer: true });
      for (const id of ['plain', 'answered', 'new-turn']) {
        expect(byId.get(id)).not.toHaveProperty('interruptedAwaitingAnswer');
      }
    }
  });

  it('keeps the waiting marker on the detail read so opening the task does not flip it back to failed', async () => {
    const { getSessionInterruptionBootAt } = await import('../../sessionInterruptionBoot.js');
    const startedAt = getSessionInterruptionBootAt() - 10_000;
    h.sqlite!.prepare(`INSERT INTO sessions
      (id, status, source, active_turn_started_at, last_turn_ended_at, created_at, updated_at, list_preview, list_message_count)
      VALUES ('asking', 'active', 'desktop', ?, ?, 1, ?, '', 0)`).run(startedAt, startedAt - 100, startedAt);
    h.sqlite!.prepare(`INSERT INTO messages
      (id, client_id, session_id, role, content, created_at) VALUES ('ask', 'ask', 'asking', 'ask_user', ?, ?)`)
      .run(JSON.stringify({ status: 'pending', requestId: 'r' }), startedAt + 10);
    const detail = await h.handlers.get('local-db:sessions:get')!({}, 'asking') as Record<string, unknown>;
    expect(detail).toMatchObject({ id: 'asking', interruptedAwaitingAnswer: true });
  });

  it('rejects the list when the account owner changes while the marker is being looked up', async () => {
    const { runDeviceLinkInvokeContext } = await import('../../../device-link/invoke-context.js');
    const { getSessionInterruptionBootAt } = await import('../../sessionInterruptionBoot.js');
    const channel = 'local-db:sessions:list';
    const startedAt = getSessionInterruptionBootAt() - 10_000;
    h.sqlite!.prepare(`INSERT INTO sessions
      (id, status, source, active_turn_started_at, last_turn_ended_at, created_at, updated_at, list_preview, list_message_count)
      VALUES ('asking', 'active', 'desktop', ?, ?, 1, ?, '', 0)`).run(startedAt, startedAt - 100, startedAt);
    h.sqlite!.prepare(`INSERT INTO messages
      (id, client_id, session_id, role, content, created_at) VALUES ('ask', 'ask', 'asking', 'ask_user', ?, ?)`)
      .run(JSON.stringify({ status: 'pending', requestId: 'r' }), startedAt + 10);
    h.captureOwner = true;
    h.flipOwnerOnAskCard = true;
    await expect(runDeviceLinkInvokeContext({ controllerDeviceId: 'phone', channel }, () =>
      h.handlers.get(channel)!({}, 50, 'active'))).rejects.toThrow(/Session owner changed/);
  });
});
