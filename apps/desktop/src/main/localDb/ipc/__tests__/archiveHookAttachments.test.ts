import { existsSync, mkdirSync, mkdtempSync, promises as fsPromises, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../schema';
import { createDbClientForHandle } from '../../client/createDbClientForHandle';

const { messages, sessions } = schema;

const h = vi.hoisted(() => ({
  db: null as ReturnType<typeof drizzle<typeof schema>> | null,
  client: null as ReturnType<typeof createDbClientForHandle> | null,
  sqlite: null as InstanceType<typeof import('better-sqlite3')> | null,
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  userDataDir: null as string | null,
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      h.handlers.set(channel, handler);
    }),
  },
  BrowserWindow: { getAllWindows: () => [] },
  app: { getPath: () => h.userDataDir, setBadgeCount: vi.fn() },
}));
vi.mock('../../../appSessionState', () => ({
  activeOwnerScopeKey: () => 'owner-archive-test',
  isAppSessionBoundaryPending: () => false,
  onAppSessionInvalidated: () => () => {},
  getDataOwnerLifetime: () => 1,
  getActiveAppSession: () => ({ mode: 'local', dataOwnerId: 'owner-archive-test', generation: 1 }),
  getActiveDataOwnerPushStamp: () => ({ dataOwnerId: 'owner-archive-test', ownerGeneration: 1 }),
  ownerScopedUserDataPath: (...parts: string[]) => path.join(h.userDataDir!, ...parts),
}));
vi.mock('../../../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../client/current', () => ({
  getCurrentDbClientSnapshot: () => h,
  getDbClient: () => h.client,
  tryGetDbClient: () => h.client,
  getCurrentDbClientUserId: () => 'archive-test-user',
  isDbClientNotReadyError: () => false,
}));
vi.mock('../../dialogueWorkspace', () => ({ ensureDialogueWorkspaceDir: vi.fn() }));
vi.mock('../../../git-context/prRefsStore', () => ({ recomputePrRefsForSession: vi.fn(async () => undefined) }));
vi.mock('../../../imageCacheStore.desktop', () => ({ removeSession: vi.fn(async () => undefined) }));
vi.mock('../../../device-link/sharedTaskRuntime.js', () => ({
  closeSharedTaskForTask: vi.fn(async () => undefined),
  prepareSharedTaskClosureForTask: vi.fn(async () => null),
  rollbackPreparedSharedTaskClosure: vi.fn(async () => undefined),
  finalizePreparedSharedTaskClosure: vi.fn(async () => undefined),
}));
vi.mock('../recentWorkdirs', () => ({ touchRecentWorkdir: vi.fn(async () => true) }));
vi.mock('../../../device-link/broadcast-tap.js', () => ({
  captureDataOwnerBroadcastScope: vi.fn(() => ({ ownerScopeKey: 'owner-archive-test:1' })),
  getSafeDataOwnerPushStamp: vi.fn(() => undefined),
  isDataOwnerBroadcastScopeCurrent: vi.fn(() => true),
  tapWindowBroadcast: vi.fn(),
}));
vi.mock('../../../sessionTaskSummary.js');
vi.mock('../../../maker-ipc/register.js', () => ({
  getHandoffProvisioningService: () => undefined,
  getSchedulerTargetLiveSession: () => undefined,
  getSessionLastUserActionAt: () => 0,
  hasPendingSchedulerTargetInput: () => false,
  isSchedulerTargetSessionBusy: () => false,
}));
vi.mock('../../../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: vi.fn(),
  isTrustedAppRendererWindow: () => true,
}));
vi.mock('../../agentIslandSessionPatch', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../agentIslandSessionPatch')>(),
  notifyAgentIslandSessionPatch: vi.fn(),
}));
vi.mock('../../../messagePersistBroadcaster.desktop', () => ({
  noteSessionClearBoundary: vi.fn(),
  backgroundTurnPredatesSessionClear: vi.fn(() => false),
  whenTurnErrorPersisted: vi.fn(async () => undefined),
}));
vi.mock('../../../scheduler-host/index.desktop.js', () => ({ getScheduleStorageIfInitialized: () => null }));
vi.mock('../../../maker-ipc/schedule.js', () => ({ broadcastSchedulerChanged: vi.fn() }));
vi.mock('../../toolResultCompaction.js', () => ({
  compactSessionToolResultsBestEffort: vi.fn(async () => undefined),
}));
vi.mock('../../../sessionIds', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../sessionIds')>(),
  resolveBusinessSessionId: (id: string) => id,
}));
vi.mock('../../../maker-host/claude-transcript-relocation.js', () => ({
  relocateClaudeTranscriptsForSessionMove: vi.fn(async () => ({ persistedSdkSessionId: null })),
}));
vi.mock('../../../maker-host/index.js', () => ({
  getMakerIfReady: () => null,
  withRehydrateCloseSuppressed: async (_id: string, task: () => Promise<void>) => task(),
}));
vi.mock('../../../turn-change-set/store.js', () => ({
  removeTurnChangeSetsForSession: vi.fn(async () => undefined),
}));
vi.mock('../../../cindy-brain/index.js');
vi.mock('../../orcaTeamStore.js', () => ({ getRemoteWorkerByProxySession: async () => null }));

import {
  patchSessionMetaInDb,
  registerSessionIpc,
  setSessionsStatusInDb,
  setSessionRuntimeCleanup,
  setSessionWorktreeBindingLookup,
  setSessionWorktreeRecycle,
  updateSessionInDb,
} from '../sessions';
import { setSessionRouteLockImplementation } from '../../sessionRouteLock';
import { configureUserDataDir } from '../../../userDataPath.js';

function createTempDb(dbFile: string): void {
  const sqlite = new Database(dbFile);
  sqlite.exec(`
    CREATE TABLE bot_session_links(session_id TEXT, bot_id TEXT, role TEXT, route_key TEXT, archived_at INTEGER);
    CREATE TABLE bot_profiles(id TEXT, status TEXT, hidden_at INTEGER);
    CREATE TABLE plugin_task_requests(id TEXT PRIMARY KEY, plugin_id TEXT, operation TEXT, payload TEXT);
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
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY NOT NULL,
      title TEXT NOT NULL DEFAULT 'Task',
      title_source TEXT,
      im_channel TEXT,
      working_dir TEXT,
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
      pinned_at INTEGER,
      snoozed_until INTEGER,
      snoozed_at INTEGER,
      archived_at INTEGER,
      inbox_handled_at INTEGER,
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
      workspace_kind TEXT NOT NULL DEFAULT 'dialogue',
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
      project_dir TEXT,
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
      agent_kind TEXT,
      created_at INTEGER NOT NULL,
      rewind_at INTEGER
    );
    CREATE TABLE orca_teams (id TEXT PRIMARY KEY, lead_session_id TEXT, status TEXT);
    CREATE TABLE orca_workers (id TEXT PRIMARY KEY, team_id TEXT, session_id TEXT,
      execution_device_id TEXT, remote_stop_confirmed_at INTEGER);
    CREATE TABLE shared_task_events (
      shared_task_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      kind TEXT NOT NULL,
      terminal INTEGER NOT NULL DEFAULT 0,
      snapshot TEXT,
      recorded_at INTEGER NOT NULL,
      PRIMARY KEY (shared_task_id, kind, revision)
    );
    CREATE TABLE mcp_app_view_states (
      message_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      server_id TEXT NOT NULL,
      server_revision TEXT NOT NULL,
      plugin_instance TEXT,
      state_json TEXT NOT NULL,
      byte_length INTEGER NOT NULL
    );
    CREATE TABLE recent_workdirs (path TEXT PRIMARY KEY NOT NULL, last_used_at INTEGER NOT NULL);
  `);
  h.sqlite = sqlite;
  h.db = drizzle(sqlite, { schema });
  h.client = createDbClientForHandle({ db: sqlite, drizzle: h.db });
}

function seedSessionWithHookAttachment(sessionId: string): {
  attachDir: string;
  hookFile: string;
  recoveredPdf: string;
} {
  const attachDir = path.join(h.userDataDir!, 'hook-attachments', sessionId);
  mkdirSync(attachDir, { recursive: true });
  const hookFile = path.join(attachDir, '1234abcd-report.pdf');
  const recoveredPdf = path.join(attachDir, `${'a'.repeat(64)}-recovered.pdf`);
  writeFileSync(hookFile, '%PDF-1.4 inbound');
  writeFileSync(recoveredPdf, '%PDF-1.4 oversized-recovered');

  h.sqlite!
    .prepare(
      `INSERT INTO sessions (id, working_dir, agent_kind, workspace_kind, status, created_at, updated_at)
       VALUES (?, ?, 'cc', 'dialogue', 'active', 1, 1)`,
    )
    .run(sessionId, path.join(h.userDataDir!, 'dialogue', sessionId));

  const content = JSON.stringify({
    text: 'analyze attachment',
    images: [],
    files: [
      { name: 'report.pdf', path: hookFile, mimeType: 'application/pdf' },
      { name: 'recovered.pdf', path: recoveredPdf, mimeType: 'application/pdf' },
    ],
  });
  h.sqlite!
    .prepare(
      `INSERT INTO messages (id, client_id, session_id, role, content, created_at)
       VALUES (?, ?, ?, 'user', ?, 2)`,
    )
    .run(`msg-${sessionId}`, `client-${sessionId}`, sessionId, content);

  return { attachDir, hookFile, recoveredPdf };
}

function createCleanupTracker() {
  const pendingLocks: Array<Promise<unknown>> = [];
  const rmSpy = vi.spyOn(fsPromises, 'rm');
  setSessionRouteLockImplementation(async (_id, task) => {
    const p = Promise.resolve().then(task);
    pendingLocks.push(p);
    return p;
  });
  return {
    rmSpy,
    async drain(): Promise<void> {
      for (let i = 0; i < 3; i += 1) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        await Promise.allSettled(pendingLocks.splice(0));
        await Promise.allSettled(rmSpy.mock.results.map((r) => r.value));
      }
    },
  };
}

describe('hook-attachments lifecycle across archive and delete', () => {
  let tracker: ReturnType<typeof createCleanupTracker>;

  beforeEach(() => {
    h.handlers.clear();
    h.userDataDir = mkdtempSync(path.join(os.tmpdir(), 'cindy-hook-attachments-'));
    configureUserDataDir(h.userDataDir);
    createTempDb(path.join(h.userDataDir, 'local.db'));
    tracker = createCleanupTracker();
    setSessionWorktreeBindingLookup(null);
    setSessionWorktreeRecycle(async () => undefined);
    setSessionRuntimeCleanup(() => {});
    registerSessionIpc(undefined, { isBusyForArchive: () => false });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    h.sqlite?.close();
    h.sqlite = null;
    h.db = null;
    h.client = null;
    if (h.userDataDir) {
      rmSync(h.userDataDir, { recursive: true, force: true });
      h.userDataDir = null;
    }
  });

  it('keeps hook-attachments intact across single-task updateSessionInDb archive -> unarchive', async () => {
    const sid = 'sess-update-archive';
    const { hookFile, recoveredPdf } = seedSessionWithHookAttachment(sid);

    await updateSessionInDb(sid, { status: 'archived' }, { isBusyForArchive: () => false });
    await tracker.drain();
    await updateSessionInDb(sid, { status: 'active' }, { isBusyForArchive: () => false });

    const [msgRow] = await h.db!.select().from(messages).where(eq(messages.sessionId, sid));
    const parsed = JSON.parse(msgRow.content) as { files: Array<{ name: string; path: string }> };
    expect(parsed.files.map((f) => f.path)).toEqual([hookFile, recoveredPdf]);
    expect(existsSync(hookFile)).toBe(true);
    expect(existsSync(recoveredPdf)).toBe(true);
    expect(readFileSync(hookFile, 'utf8')).toBe('%PDF-1.4 inbound');
  });

  it('keeps hook-attachments intact across patch-meta archive -> unarchive', async () => {
    const sid = 'sess-patch-meta-archive';
    const { hookFile, recoveredPdf } = seedSessionWithHookAttachment(sid);

    const patchMeta = h.handlers.get('local-db:sessions:patch-meta')!;
    await patchMeta({}, sid, { status: 'archived' });
    await tracker.drain();
    await patchSessionMetaInDb(sid, { status: 'active' });

    expect(existsSync(hookFile)).toBe(true);
    expect(existsSync(recoveredPdf)).toBe(true);
  });

  it('keeps hook-attachments intact across batch setSessionsStatusInDb archive -> unarchive', async () => {
    const sid = 'sess-batch-archive';
    const { hookFile, recoveredPdf } = seedSessionWithHookAttachment(sid);

    await setSessionsStatusInDb([sid], 'archived', { isBusyForArchive: () => false });
    await tracker.drain();
    await setSessionsStatusInDb([sid], 'active', { isBusyForArchive: () => false });

    expect(existsSync(hookFile)).toBe(true);
    expect(existsSync(recoveredPdf)).toBe(true);
  });

  it('removes hook-attachments when a previously archived session is permanently deleted', async () => {
    const sidUpdate = 'sess-archive-then-delete-update';
    const sidPatch = 'sess-archive-then-delete-patch';
    const a = seedSessionWithHookAttachment(sidUpdate);
    const b = seedSessionWithHookAttachment(sidPatch);

    await updateSessionInDb(sidUpdate, { status: 'archived' }, { isBusyForArchive: () => false });
    await patchSessionMetaInDb(sidPatch, { status: 'archived' }, { isBusyForArchive: () => false });
    await tracker.drain();
    expect(existsSync(a.hookFile)).toBe(true);
    expect(existsSync(b.hookFile)).toBe(true);

    await updateSessionInDb(sidUpdate, { status: 'deleted' }, { isBusyForArchive: () => false });
    await patchSessionMetaInDb(sidPatch, { status: 'deleted' }, { isBusyForArchive: () => false });

    await vi.waitFor(() => {
      expect(existsSync(a.attachDir)).toBe(false);
      expect(existsSync(b.attachDir)).toBe(false);
    });
  });

  it('removes hook-attachments when an active session is deleted directly', async () => {
    const sid = 'sess-direct-delete';
    const { attachDir, hookFile } = seedSessionWithHookAttachment(sid);
    expect(existsSync(hookFile)).toBe(true);

    await updateSessionInDb(sid, { status: 'deleted' }, { isBusyForArchive: () => false });

    await vi.waitFor(() => {
      expect(existsSync(attachDir)).toBe(false);
    });
  });

  it('skips removing hook-attachments if session status is no longer deleted when the route lock runs', async () => {
    const sid = 'sess-restored-before-cleanup';
    const { hookFile } = seedSessionWithHookAttachment(sid);

    let lockCalls = 0;
    const gate = Promise.withResolvers<void>();
    const cleanupEntered = Promise.withResolvers<void>();
    const deferredTasks: Array<Promise<unknown>> = [];
    setSessionRouteLockImplementation(async (_id, task) => {
      lockCalls += 1;
      if (lockCalls >= 2) {
        cleanupEntered.resolve();
        const p = gate.promise.then(task);
        deferredTasks.push(p);
        return p;
      }
      return task();
    });

    await updateSessionInDb(sid, { status: 'deleted' }, { isBusyForArchive: () => false });
    await cleanupEntered.promise;
    h.sqlite!.prepare("UPDATE sessions SET status = 'active' WHERE id = ?").run(sid);
    gate.resolve();
    await Promise.allSettled(deferredTasks);
    await tracker.drain();

    expect(existsSync(hookFile)).toBe(true);
  });
});
