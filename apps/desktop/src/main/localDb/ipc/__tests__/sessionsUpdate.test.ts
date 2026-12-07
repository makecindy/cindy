import { closeIdleDesktopSessionForMove } from '../sessionWorkingDirMove.desktop.js';
import { configureUserDataDir } from '../../../userDataPath.js';
import { configureOwnerContext } from '../../../ownerContext.js';
import { _setStoreForTests } from '../../../worktree/worktreeStore.js';
import { registerMakerSessionCreateHandler } from '../../../maker-ipc/sessionCreateHandler';
import { MAKER_INVOKE } from '../../../maker-ipc/channels';
import { hasSendToSessionLock, withSendToSessionLock } from '../../../maker-ipc/sendToSessionLock';
import { setSessionOpeningModelAdmission, type SessionOpenBody } from '../../sessionOpening';
import { createUserSession } from '../createUserSession';
import type { CreateWorktreeReq, CreateWorktreeResp } from '../../../worktree/types';
/**
 * sessionsUpdate.test.ts — `local-db:sessions:update` handler 集成接线。
 * -------------------------------------------------------------------
 * 覆盖持久化后需要广播的增量字段，以及会话移动触发 CLI 转录迁移的边界：
 * workingDir 实际变化、且会话是本机 cc 会话时，必须在查询返回行之前调用
 * relocateClaudeTranscriptsForSessionMove(旧值 → 新值)，并把迁移中持久化的最新
 * sdkSessionId 并入返回行与广播 patch；其它会话或未实际移动时不得调用。
 *
 * 通过 mock electron ipcMain 捕获真实 handler + 内存 sqlite 全列 sessions 表做集成断言。
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { InvokeResultPayload } from '@cindy/device-link';
import { isAutoResumeFailureSupersededBySession } from '@cindy/maker-shared/schedule-model';

import * as schema from '../../schema';
import type { DbClient } from '../../client/DbClient';
import { createDrizzleProxy } from '../../client/drizzleProxy';
import { createDbClientForHandle } from '../../client/createDbClientForHandle';
import { tx as runDbTransaction } from '../../worker/opHandlers/tx';
import type { SessionRouteLock } from '../../sessionRouteLock';
import { normalizeWorkingDirForStorage } from '../../../../shared/workingDir';
import { isWorktreeMoveBlockedError } from '../../../../shared/worktreeMoveGuardError';
import {
  isSessionContextWindowBudgetCustomized,
  readSessionContextWindowBudget,
  writeSessionContextWindowBudget,
} from '../../../maker-host/session-context-budget-store.js';

const { messages, recentWorkdirs, sessions } = schema;

type SessionRouteLockMock = SessionRouteLock &
  MockInstance<(sessionId: string, task: () => Promise<unknown>) => Promise<unknown>>;

const h = vi.hoisted(() => ({
  db: null as ReturnType<typeof drizzle> | null,
  client: null as { drizzle: ReturnType<typeof drizzle> } | null,
  sqlite: null as InstanceType<typeof import('better-sqlite3')> | null,
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  setBadgeCount: vi.fn(),
  relocate: vi.fn(async (): Promise<{ persistedSdkSessionId: string | null }> => ({
    persistedSdkSessionId: null,
  })),
  closeSession: vi.fn(async (_sessionId: string) => undefined),
  closeSharedTask: vi.fn(async (_sessionId: string, _database: unknown): Promise<void> => undefined),
  prepareSharedTaskClosure: vi.fn(async (_sessionId: string, _database: unknown): Promise<{ sessionId: string; marker: number; rowIds: number[] } | null> => null),
  rollbackSharedTaskClosure: vi.fn(async (_database: unknown, _prepared: unknown) => undefined),
  finalizeSharedTaskClosure: vi.fn(async (_database: unknown, _prepared: unknown) => undefined),
  commitBotProfileDeletion: vi.fn(async (): Promise<{
    status: 'archived' | 'deleted';
    sessionIds: string[];
    sessionStates: Array<{ id: string; status: 'archived' | 'deleted'; source: string }>;
  }> => ({ status: 'archived', sessionIds: [], sessionStates: [] })),
  tapWindowBroadcast: vi.fn(),
  windows: [] as Array<{
    trusted?: boolean;
    isDestroyed: ReturnType<typeof vi.fn>;
    webContents: { send: ReturnType<typeof vi.fn> };
  }>,
  summarizeSession: vi.fn(async () => undefined),
  stopAndRemovePiSubagentRuns: vi.fn(async (_root: string) => true),
  writePiSubagentDeletedTombstone: vi.fn(
    async (_agentHome: string, _sessionId: string) => undefined,
  ),
  clearPiSubagentDeletedTombstone: vi.fn(
    async (_agentHome: string, _sessionId: string) => undefined,
  ),
  getMakerIfReady: vi.fn(
    (): {
      isSessionAlive: (id: string) => boolean;
      closeSession: (id: string) => Promise<void>;
    } | null => null,
  ),
  closeIdleSessionForMove: vi.fn(async (_sessionId: string) => true),
  withRehydrateCloseSuppressed: vi.fn(async (_sessionId: string, task: () => Promise<void>) =>
    task(),
  ),
  setPinnedSectionCardMode: vi.fn(),
  touchRecentWorkdir: vi.fn(
    async (
      _path: string | null | undefined,
      _atMs?: number,
      _platform?: NodeJS.Platform,
      _client?: { drizzle: ReturnType<typeof drizzle> },
    ) => true,
  ),
  captureOwnerScope: false,
  ownerCurrent: true,
  ownerGeneration: 1,
  userId: undefined as string | undefined,
  clientEpoch: 1,
  requestRecycle: vi.fn(async () => undefined),
  routeLock: vi.fn(async <T>(_sessionId: string, task: () => Promise<T>): Promise<T> =>
    task(),
  ) as SessionRouteLockMock,
  runtimeCleanup: vi.fn(),
  compactSessionToolResultsBestEffort: vi.fn(async () => undefined),
  userDataDir: null as string | null,
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      h.handlers.set(channel, handler);
    }),
  },
  BrowserWindow: { getAllWindows: () => h.windows },
  // status 写路径(removeHookAttachmentDir / removeTurnChangeSetsForSession)会调
  // app.getPath('userData') 并对真实文件系统做 fire-and-forget fs.rm。这里返回每次
  // 测试用 mkdtemp 生成的独立目录，避免并发 worktree 共享同一字面量路径互相删 fixture，
  // 也避免 Windows 把 POSIX 字面量解析成盘符根相对路径。
  app: { getPath: () => h.userDataDir, setBadgeCount: h.setBadgeCount },
}));
vi.mock('@cindy/maker-core/pi-subagent-runs', () => ({
  piSubagentRunRoot: (agentHome: string, sessionId: string) =>
    path.join(agentHome, 'runtime', 'pi-subagent-runs', sessionId),
  stopAndRemovePiSubagentRuns: h.stopAndRemovePiSubagentRuns,
  writePiSubagentDeletedTombstone: h.writePiSubagentDeletedTombstone,
  clearPiSubagentDeletedTombstone: h.clearPiSubagentDeletedTombstone,
}));
vi.mock('../../../appSessionState', () => ({
  activeOwnerScopeKey: () => 'owner-a',
  isAppSessionBoundaryPending: () => false,
  getDataOwnerLifetime: () => 1,
  getActiveAppSession: () => ({ dataOwnerId: 'owner-a', generation: 1 }),
  getActiveDataOwnerPushStamp: () => ({ dataOwnerId: 'owner-a', ownerGeneration: 1 }),
  ownerScopedUserDataPath: (...parts: string[]) => path.join(h.userDataDir!, ...parts),
}));
vi.mock('../../../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../client/current', () => ({
  getCurrentDbClientSnapshot: () => h,
  getDbClient: () => h.client,
  tryGetDbClient: () => h.client,
  getCurrentDbClientUserId: () => 'test-user',
}));
vi.mock('../../botProfileDeletionStore.js', () => ({
  commitBotProfileDeletion: h.commitBotProfileDeletion,
}));
vi.mock('../../dialogueWorkspace', () => ({ ensureDialogueWorkspaceDir: vi.fn() }));
vi.mock('../../../git-context/prRefsStore', () => ({
  recomputePrRefsForSession: vi.fn(async () => undefined),
}));
vi.mock('../../../imageCacheStore.desktop', () => ({ removeSession: vi.fn(async () => undefined) }));
vi.mock('../../../device-link/sharedTaskRuntime.js', () => ({
  closeSharedTaskForTask: h.closeSharedTask,
  prepareSharedTaskClosureForTask: h.prepareSharedTaskClosure,
  rollbackPreparedSharedTaskClosure: h.rollbackSharedTaskClosure,
  finalizePreparedSharedTaskClosure: h.finalizeSharedTaskClosure,
}));
vi.mock('../recentWorkdirs', () => ({ touchRecentWorkdir: h.touchRecentWorkdir }));
vi.mock('../../../device-link/broadcast-tap.js', () => ({
  captureDataOwnerBroadcastScope: vi.fn(() =>
    h.captureOwnerScope ? { ownerScopeKey: `owner-a:${h.ownerGeneration}` } : null,
  ),
  getSafeDataOwnerPushStamp: vi.fn(() => undefined),
  isDataOwnerBroadcastScopeCurrent: vi.fn((scope: { ownerScopeKey?: string }) =>
    h.ownerCurrent && scope.ownerScopeKey === `owner-a:${h.ownerGeneration}`),
  tapWindowBroadcast: h.tapWindowBroadcast,
}));
vi.mock('../../../sessionTaskSummary.js', () => ({
  backfillPinnedSessionSummaries: vi.fn(),
  maybeGenerateSessionTaskSummary: h.summarizeSession,
  setPinnedSectionCardMode: h.setPinnedSectionCardMode,
}));
vi.mock('../../../maker-ipc/register.js', () => ({
  getHandoffProvisioningService: () => undefined,
}));
vi.mock('../../../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: vi.fn(),
  isTrustedAppRendererWindow: (w: { trusted?: boolean; isDestroyed: () => boolean }) =>
    !w.isDestroyed() && w.trusted !== false,
}));
vi.mock('../../agentIslandSessionPatch', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../agentIslandSessionPatch')>(),
  notifyAgentIslandSessionPatch: vi.fn(),
}));
vi.mock('../../../messagePersistBroadcaster.desktop', () => ({
  noteSessionClearBoundary: vi.fn(),
  backgroundTurnPredatesSessionClear: vi.fn(() => false),
}));
vi.mock('../../toolResultCompaction.js', () => ({
  compactSessionToolResultsBestEffort: h.compactSessionToolResultsBestEffort,
}));
vi.mock('../../../sessionIds', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../sessionIds')>(),
  resolveBusinessSessionId: (id: string) => id,
}));
vi.mock('../../../maker-host/claude-transcript-relocation.js', () => ({
  relocateClaudeTranscriptsForSessionMove: h.relocate,
}));
// Loaded dynamically by the cleanup's launcher gate; the real module pulls in
// the whole Host.
vi.mock('../../../maker-host/index.js', () => ({
  getMakerIfReady: h.getMakerIfReady,
  withRehydrateCloseSuppressed: h.withRehydrateCloseSuppressed,
}));
// delete 路径的 removeHookAttachmentDir 会真删 turn change-set;归档路径动态
// import cindy-brain(重副作用模块)。两者都 mock 掉,本文件只断言广播行为。
vi.mock('../../../turn-change-set/store.js', () => ({
  removeTurnChangeSetsForSession: vi.fn(async () => undefined),
}));
vi.mock('../../../cindy-brain/index.js', () => ({
  notifyGhostSessionEvent: vi.fn(),
}));
// 偏好文件不可读时 store 会拒绝写（保留坏文件给人工修）：个别用例需要让它抛错。
vi.mock('../../../maker-host/session-context-budget-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../maker-host/session-context-budget-store.js')>();
  return { ...actual, writeSessionContextWindowBudget: vi.fn(actual.writeSessionContextWindowBudget) };
});

import { PendingCredentialSwitchService } from '../../../maker-ipc/pendingCredentialSwitch.js';
import {
  createRetireScheduledBaseline,
  createSessionRuntimeCleanup,
  createSessionRuntimeProjection,
  createSessionRuntimeProjector,
  createUpdateScheduledPreference,
} from '../../../maker-ipc/sessionRuntimeProjection.js';
import { projectModelGroupSessionBinding } from '../../../model-groups/sessionBindings.js';
import { readAgentSwitchSessionRow } from '../../../maker-ipc/agentSwitchDepsCore.js';
import { acceptSessionRuntimeMutation, clearSessionRuntimeControlState } from '../../../maker-ipc/sessionRuntimeControl.js';

import {
  applyAgentSwitchToSessionRow,
  broadcastSessionPatched,
  deleteBotProfileAndDetachSessionsInDb,
  patchSessionMetaInDb,
  promoteSideChatLeadInDb,
  renameSessionTitlesInDb,
  setSideChatArchiveCleanup,
  restoreArchivedSessionForSend,
  persistSessionFields,
  registerSessionIpc,
  resumeDeletedPiSubagentCleanup,
  setSessionRuntimeCleanup,
  setSessionsSnoozeInDb,
  setSessionWorktreeBindingLookup,
  setSessionWorktreeRecycle,
  updateSessionInDb,
  touchUserSendInDb,
  touchSessionActivityInDb,
} from '../sessions';
import {
  beginSessionTurnEndedSuppression,
  drainSessionActiveTurnWrites,
  markSessionSilentContinuationStarted,
  markSessionTurnEnded,
  markSessionTurnEndedAfterBarrier,
} from '../../sessionActiveTurn';
import {
  clearAllSessionAttention,
  getAttentionCount,
  markSessionNeedsAttention,
} from '../../../appBadgeService';
import { retireDeletedPiSubagentState } from '../piSubagentDeletion';
import { setSessionRouteLockImplementation } from '../../sessionRouteLock';
import { setSessionRestoreObserver } from '../../sessionRestoreRetention';
import { assertTrustedAppRendererEvent } from '../../../security/trustedAppRenderer.js';
import { createRemoteSessionsStatusSetter } from '../../../mcp-integrations/sessionStatusRemote.js';
import { TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE } from '../../archiveBusyGuard.js';
import * as sessionQueries from '../../sessionQueries';
import { getDbClient } from '../../client/current';
import { sessionToCamel, setSessionRuntimeProjector } from '../../mapper';
import { readSessionInboxFacts } from '../../sessionInboxFacts';
import { keepInboxCountedTasks, projectHostTaskActivity } from '../../../device-link/taskActivity';
import type { AgentIslandSessionSnapshot } from '../../../../shared/agentIsland';

function createDb(): void {
  const sqlite = new Database(':memory:');
  // 与 schema.ts 的 sessions/messages 全列对齐(selectSessionWithCount select 全列)。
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
      title TEXT NOT NULL DEFAULT 'New CCS',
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
      project_dir TEXT,
      plan_mode_enabled INTEGER NOT NULL DEFAULT 0,
      active_turn_started_at INTEGER,
      active_turn_pid INTEGER,
      last_turn_ended_at INTEGER,
      list_preview TEXT,
      list_preview_role TEXT,
      list_message_count INTEGER
    );
    CREATE TABLE mcp_app_view_states (
      message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      server_id TEXT NOT NULL, server_revision TEXT NOT NULL, plugin_instance TEXT,
      state_json TEXT NOT NULL, byte_length INTEGER NOT NULL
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
    CREATE TABLE orca_teams (id TEXT PRIMARY KEY, lead_session_id TEXT, status TEXT);
    CREATE TABLE orca_workers (id TEXT PRIMARY KEY, team_id TEXT, session_id TEXT);
    CREATE TABLE recent_workdirs (
      path TEXT PRIMARY KEY NOT NULL,
      last_used_at INTEGER NOT NULL
    );
  `);
  const insert = sqlite.prepare(`
    INSERT INTO sessions (id, working_dir, agent_kind, remote_host_id, workspace_kind, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 1, 1)
  `);
  insert.run('cc-local', '/old/dir', 'cc', null, 'dialogue');
  insert.run('codex-local', '/old/dir', 'codex', null, 'dialogue');
  insert.run('pi-local', '/old/dir', 'pi', null, 'dialogue');
  insert.run('cc-remote', '/remote/dir', 'cc', 'host-1', 'project');
  sqlite
    .prepare(
      `
    INSERT INTO sessions (
      id, working_dir, agent_kind, remote_host_id, workspace_kind, source, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, 'review', 1, 1)
  `,
    )
    .run('review-local', '/review/dir', 'codex', null, 'dialogue');
  sqlite
    .prepare(
      `
    INSERT INTO sessions (
      id, working_dir, agent_kind, remote_host_id, workspace_kind, source, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, 'bot', 1, 1)
  `,
    )
    .run('bot-local', '/bot/dir', 'pi', null, 'dialogue');
  h.sqlite = sqlite;
  h.db = drizzle(sqlite, { schema: { messages, recentWorkdirs, sessions } });
  h.client = { drizzle: h.db };
}

async function invokeUpdate(id: string, patch: Record<string, unknown>): Promise<unknown> {
  const handler = h.handlers.get('local-db:sessions:update');
  if (!handler) throw new Error('update handler not registered');
  return handler({}, id, patch);
}

async function invokePatchMeta(id: string, patch: Record<string, unknown>): Promise<unknown> {
  const handler = h.handlers.get('local-db:sessions:patch-meta');
  if (!handler) throw new Error('patch-meta handler not registered');
  return handler({}, id, patch);
}

async function invokeCreate(body: Record<string, unknown>): Promise<unknown> {
  const handler = h.handlers.get('local-db:sessions:create');
  if (!handler) throw new Error('create handler not registered');
  return handler({ sender: { id: 7 } }, body);
}

it('rejects an interrupted-alert read from a retired owner and allows a fresh read to find the alert', async () => {
  h.captureOwnerScope = true;
  h.sqlite!.prepare('UPDATE sessions SET active_turn_started_at = ? WHERE id = ?').run(1000, 'cc-local');
  const handler = h.handlers.get('local-db:sessions:interrupted-pending')!;
  const staleRead = handler({});
  h.ownerCurrent = false;
  await expect(staleRead).rejects.toThrow('[PRECONDITION_FAILED]');

  h.ownerCurrent = true;
  await expect(handler({})).resolves.toEqual(['cc-local']);
});

it('rejects stale reads without a newer owner generation joining their flights', async () => {
  h.captureOwnerScope = true;
  h.userId = 'owner-a';
  const list = h.handlers.get('local-db:sessions:list')!;
  const getMany = h.handlers.get('local-db:sessions:get-many')!;
  const get = h.handlers.get('local-db:sessions:get')!;
  const staleList = list({}, 20, 'active');
  const staleBatch = getMany({}, ['cc-local']);
  const staleDetail = get({}, 'cc-local');
  h.ownerGeneration += 1;
  await Promise.all([
    expect(staleList).rejects.toThrow('[PRECONDITION_FAILED]'),
    expect(staleBatch).rejects.toThrow('[PRECONDITION_FAILED]'),
    expect(staleDetail).rejects.toThrow('[PRECONDITION_FAILED]'),
    expect(list({}, 20, 'active')).resolves.toEqual(expect.arrayContaining([expect.objectContaining({ id: 'cc-local' })])),
    expect(getMany({}, ['cc-local'])).resolves.toEqual([expect.objectContaining({ id: 'cc-local' })]),
    expect(get({}, 'cc-local')).resolves.toMatchObject({ id: 'cc-local' }),
  ]);
});

beforeEach(() => {
  // Exercise the real worktree lookup without constructing electron-store in this Node fixture.
  // Each case owns its registry; the separate safe-directory cleanup store is never used here.
  const memory = new Map<string, unknown>([['worktrees', {}]]);
  _setStoreForTests({
    get: (key: string, fallback: unknown) => memory.get(key) ?? fallback,
    set: (key: string, value: unknown) => { memory.set(key, value); },
  } as unknown as NonNullable<Parameters<typeof _setStoreForTests>[0]>);
  clearAllSessionAttention();
  setSessionOpeningModelAdmission(async body => body);
  vi.clearAllMocks();
  h.commitBotProfileDeletion.mockReset();
  h.relocate.mockImplementation(async () => ({ persistedSdkSessionId: null }));
  h.commitBotProfileDeletion.mockResolvedValue({ status: 'archived', sessionIds: [], sessionStates: [] });
  h.closeSession.mockClear();
  h.routeLock.mockImplementation(async (_sessionId, task) => task());
  h.touchRecentWorkdir.mockImplementation(async () => true);
  h.captureOwnerScope = false;
  h.ownerCurrent = true;
  h.ownerGeneration = 1;
  h.userId = undefined;
  h.requestRecycle.mockResolvedValue(undefined);
  h.handlers.clear();
  h.windows = [];
  h.stopAndRemovePiSubagentRuns.mockClear();
  h.stopAndRemovePiSubagentRuns.mockImplementation(async () => true);
  h.writePiSubagentDeletedTombstone.mockClear();
  h.writePiSubagentDeletedTombstone.mockImplementation(async () => undefined);
  h.clearPiSubagentDeletedTombstone.mockClear();
  h.clearPiSubagentDeletedTombstone.mockImplementation(async () => undefined);
  h.getMakerIfReady.mockReset();
  h.closeIdleSessionForMove.mockReset();
  h.closeIdleSessionForMove.mockImplementation(async (sessionId) => {
    await h.withRehydrateCloseSuppressed(sessionId, () => h.closeSession(sessionId));
    return true;
  });
  h.withRehydrateCloseSuppressed.mockClear();
  h.withRehydrateCloseSuppressed.mockImplementation(async (_sessionId, task) => task());
  h.getMakerIfReady.mockReturnValue({ isSessionAlive: () => false, closeSession: h.closeSession });
  h.userDataDir = mkdtempSync(path.join(os.tmpdir(), 'cindy-sessions-update-'));
  configureUserDataDir(h.userDataDir);
  configureOwnerContext({
    read: () => ({ dataOwnerId: 'owner-a', generation: 1, boundaryPending: false }),
    fallbackBaseDir: () => h.userDataDir!,
  });
  createDb();
  setSessionRouteLockImplementation(h.routeLock);
  setSessionRuntimeCleanup(h.runtimeCleanup);
  setSessionWorktreeRecycle(h.requestRecycle);
  setSessionWorktreeBindingLookup(null);
  registerSessionIpc(undefined, { isBusyForProjectArchive: id => id === 'busy', closeIdleSessionForMove: h.closeIdleSessionForMove });
});

afterEach(async () => {
  setSessionRestoreObserver(null);
  _setStoreForTests(null);
  setSessionRuntimeCleanup(null);
  setSideChatArchiveCleanup(undefined);
  setSessionWorktreeBindingLookup(null);
  setSessionWorktreeRecycle(null);
  setSessionRouteLockImplementation(null);
  const dir = h.userDataDir;
  if (dir) {
    rmSync(dir, { recursive: true, force: true });
    h.userDataDir = null;
  }
});

// 测试价值
// - 生产入口与可观察结果：经 createUserSession 验证延迟创建在模型准入期间被取消时，assertCurrent 阻止最终
//   SQLite INSERT 落库且不触发 notifyPluginSessionCreated。
// - Bug／规则依据：docs/dev-rules/protocol-compatibility/agent-prewarm-and-remote-send-path.md（延迟创建须受既有创建取消围栏约束）。
// - 现有覆盖缺口：原有用例未测 createUserSession 的 assertCurrent 在模型准入完成后拦截最终写库。
// - 最小失败输入：model admission 回调里翻转取消态，随后调用真实 createUserSession。
// - tier：unit（内存 SQLite fixture）。
it('does not persist a deferred dialogue cancelled while model admission was pending', async () => {
  let current = true;
  setSessionOpeningModelAdmission(async body => { current = false; return body; });
  const notify = vi.fn();
  await expect(createUserSession({ id: 'cancelled-dialogue', agentKind: 'codex', model: 'gpt-5.4', workspaceKind: 'dialogue' }, {
    senderId: 0,
    userDataDir: h.userDataDir!,
    notifyPluginSessionCreated: notify,
    assertCurrent: () => { if (!current) throw new Error('creation cancelled'); },
  })).rejects.toThrow('creation cancelled');
  expect(h.sqlite!.prepare('SELECT id FROM sessions WHERE id = ?').get('cancelled-dialogue')).toBeUndefined();
  expect(notify).not.toHaveBeenCalled();
});

// 测试价值
// - 生产入口与可观察结果：经 createUserSession 验证远程延迟创建传入 ignoreLocalDraftDefaults: true 时，
//   模型准入收到 sourceSessionId=null（不回退本机 New Maker 草稿），且 resolveContextWindow 与
//   local-db:sessions:get 一致投影 contextWindow；未传该标记时保持原 undefined 语义。
// - Bug／规则依据：docs/dev-rules/protocol-compatibility/agent-prewarm-and-remote-send-path.md（手机默认路由不得被电脑本地草稿劫持，返回投影含 contextWindow）。
// - 现有覆盖缺口：原有用例未覆盖 ignoreLocalDraftDefaults 隔离本机草稿与 resolveContextWindow 投影。
// - 最小失败输入：同一模型下传/不传 ignoreLocalDraftDefaults 调用真实 createUserSession。
// - tier：unit（内存 SQLite fixture）。
it('isolates deferred mobile dialogue admission from local draft defaults and projects contextWindow', async () => {
  const seenSources: Array<string | null | undefined> = [];
  setSessionOpeningModelAdmission(async (body, sourceSessionId) => {
    seenSources.push(sourceSessionId);
    return body;
  });
  const remoteRow = await createUserSession({ id: 'remote-default-dialogue', agentKind: 'cc', model: 'claude-sonnet-4-6', workspaceKind: 'dialogue' }, {
    senderId: 0,
    userDataDir: h.userDataDir!,
    notifyPluginSessionCreated: vi.fn(),
    ignoreLocalDraftDefaults: true,
    resolveContextWindow: () => 200_000,
  });
  const localRow = await createUserSession({ id: 'local-default-dialogue', agentKind: 'cc', model: 'claude-sonnet-4-6', workspaceKind: 'dialogue' }, {
    senderId: 7,
    userDataDir: h.userDataDir!,
    notifyPluginSessionCreated: vi.fn(),
  });
  expect(seenSources).toEqual([null, undefined]);
  expect(remoteRow.contextWindow).toBe(200_000);
  expect(localRow.contextWindow).toBe(0);
});

// Unit: host IPC preserves durable history and only stops the validated linked task.
it('scopes linked archive to the raw source and parent, and retries cleanup on the persisted archive', async () => {
  h.sqlite!.exec(`
    UPDATE sessions SET source = 'side-chat', parent_session_id = 'cc-local',
      side_chat_promoted = 1, orca_role = 'lead' WHERE id = 'codex-local';
  `);
  const cleanup = vi.fn(async () => {
    const row = h.sqlite!.prepare("SELECT status, side_chat_close_pending FROM sessions WHERE id = 'codex-local'").get();
    expect(row).toEqual({ status: 'archived', side_chat_close_pending: 1 });
  }).mockRejectedValueOnce(new Error('shutdown interrupted'));
  setSideChatArchiveCleanup(cleanup);
  const patch = (archiveSideChatParentId: string) => invokePatchMeta('codex-local', { status: 'archived', archiveSideChatParentId });
  await expect(patch('wrong-parent')).rejects.toThrow('no longer matches');
  expect(cleanup).not.toHaveBeenCalled();
  await expect(patch('cc-local')).rejects.toThrow('shutdown interrupted');
  expect(h.tapWindowBroadcast).not.toHaveBeenCalledWith('local-db:sessions:patched',
    expect.objectContaining({ sessionId: 'codex-local', patch: expect.objectContaining({ status: 'archived' }) }));
  await expect(invokePatchMeta('codex-local', { status: 'active' })).rejects.toThrow('Finish closing the follow-up');
  await expect(patch('cc-local')).resolves.toMatchObject({ status: 'archived', parentSessionId: 'cc-local' });
  expect(h.tapWindowBroadcast).toHaveBeenCalledWith('local-db:sessions:patched',
    expect.objectContaining({ sessionId: 'codex-local', patch: expect.objectContaining({ status: 'archived', orcaRole: null }) }));
  await expect(patch('cc-local')).resolves.toMatchObject({ status: 'archived', orcaRole: null });
  expect(cleanup).toHaveBeenCalledTimes(2);
  expect(h.sqlite!.prepare("SELECT side_chat_close_pending FROM sessions WHERE id = 'codex-local'").pluck().get()).toBe(0);
  await expect(invokePatchMeta('codex-local', { status: 'active' })).resolves.toMatchObject({ status: 'active' });
  expect(h.sqlite!.prepare("SELECT status FROM sessions WHERE id = 'cc-local'").get()).toEqual({ status: 'active' });
});

// DB IPC tier: generic patch-meta archives a linked team without recording a close.
it('restores an ordinary linked-task archive and leaves its Orca Lead role intact', async () => {
  h.sqlite!.exec(`
    UPDATE sessions SET source = 'side-chat', parent_session_id = 'cc-local',
      side_chat_promoted = 1, orca_role = 'lead' WHERE id = 'codex-local';
  `);
  const cleanup = vi.fn(async () => {});
  setSideChatArchiveCleanup(cleanup);
  await expect(invokePatchMeta('codex-local', { status: 'archived' })).resolves.toMatchObject({ status: 'archived', orcaRole: 'lead' });
  await expect(invokePatchMeta('codex-local', { status: 'archived', archiveSideChatParentId: 'cc-local' }))
    .resolves.toMatchObject({ status: 'archived', orcaRole: 'lead' });
  await expect(invokePatchMeta('codex-local', { status: 'active' })).resolves.toMatchObject({ status: 'active', orcaRole: 'lead' });
  expect(cleanup).not.toHaveBeenCalled();
});

// DB IPC: an ordinary archive leaves the team active. A persisted tab can
// still submit explicit close, which must commit the stop before responding.
it.each(['local', 'device-link'])('stops an ordinarily archived follow-up on explicit close (%s)', async route => {
  h.sqlite!.exec(`
    CREATE TABLE shared_task_events (shared_task_id TEXT, session_id TEXT, revision INTEGER,
      kind TEXT, terminal INTEGER, snapshot TEXT, recorded_at INTEGER,
      PRIMARY KEY (shared_task_id, kind, revision));
    UPDATE sessions SET source = 'side-chat', parent_session_id = 'cc-local',
      side_chat_promoted = 1, orca_role = 'lead' WHERE id = 'codex-local';
    INSERT INTO orca_teams VALUES ('team', 'codex-local', 'active');
    INSERT INTO orca_workers (id, team_id) VALUES ('worker', 'team');
  `);
  Object.assign(h.client!, { tx: async (name: string, args: unknown) => runDbTransaction(h.sqlite!, { name, args }) });
  const status = () => h.sqlite!.prepare("SELECT status FROM orca_teams WHERE id = 'team'").pluck().get();
  const intent = () => h.sqlite!.prepare("SELECT side_chat_close_pending FROM sessions WHERE id = 'codex-local'").pluck().get();
  const cleanup = vi.fn(async () => {
    expect(intent()).toBe(1);
    h.sqlite!.exec("UPDATE orca_teams SET status = 'completed' WHERE id = 'team'");
  }).mockRejectedValueOnce(new Error('shutdown interrupted'));
  setSideChatArchiveCleanup(cleanup);
  const archive = route === 'local' ? invokeUpdate : invokePatchMeta;
  await expect(archive('codex-local', { status: 'archived' })).resolves.toMatchObject({ status: 'archived', orcaRole: 'lead' });
  expect(status()).toBe('active');
  expect(intent()).toBe(0);
  expect(cleanup).not.toHaveBeenCalled();
  const close = () => invokePatchMeta('codex-local', { status: 'archived', archiveSideChatParentId: 'cc-local' });
  await expect(close()).rejects.toThrow('shutdown interrupted');
  expect(status()).toBe('active');
  expect(intent()).toBe(1);
  await expect(close()).resolves.toMatchObject({ status: 'archived', orcaRole: null });
  expect(status()).toBe('completed');
  expect(intent()).toBe(0);
  await expect(close()).resolves.toMatchObject({ status: 'archived', orcaRole: null });
  expect(cleanup).toHaveBeenCalledTimes(2);
});

// DB IPC tier: a close admitted while cleanup is pending must not reach a
// replacement collaboration if restore wins the route lock first.
it.each(['active', 'archived'])('rejects a queued close retry after a replacement team is %s', async status => {
  h.sqlite!.exec(`
    UPDATE sessions SET source = 'side-chat', parent_session_id = 'cc-local',
      status = 'archived', side_chat_promoted = 1, side_chat_close_pending = 1, orca_role = 'lead'
      WHERE id = 'codex-local';
    INSERT INTO orca_teams VALUES ('old-team', 'codex-local', 'active');
  `);
  const cleanup = vi.fn(async () => {});
  setSideChatArchiveCleanup(cleanup);
  setSessionRouteLockImplementation(async (_id, task) => {
    h.sqlite!.exec(`
      UPDATE orca_teams SET status = 'completed' WHERE id = 'old-team';
      UPDATE sessions SET status = '${status}', side_chat_close_pending = 0 WHERE id = 'codex-local';
      INSERT INTO orca_teams VALUES ('new-team', 'codex-local', 'active');
    `);
    return task();
  });
  await expect(invokePatchMeta('codex-local', { status: 'archived', archiveSideChatParentId: 'cc-local' }))
    .rejects.toThrow('changed while closing');
  expect(cleanup).not.toHaveBeenCalled();
  expect(h.sqlite!.prepare("SELECT status FROM orca_teams WHERE id = 'new-team'").pluck().get()).toBe('active');
});

// DB IPC regression: a committed worker promotes only its owning follow-up.
// The production update and detail read must leave the raw provenance and native identity intact.
it('makes a follow-up independently visible only when its worker exists', async () => {
  h.sqlite!.exec(`
    INSERT INTO orca_teams VALUES ('team', 'codex-local', 'active');
    UPDATE sessions SET source = 'side-chat', parent_session_id = 'cc-local',
      sdk_session_id = 'native-fork', orca_role = 'lead' WHERE id = 'codex-local';
  `);
  const read = () => h.handlers.get('local-db:sessions:get')!({}, 'codex-local');
  await promoteSideChatLeadInDb('codex-local', 'team', 'worker');
  expect(await read()).toMatchObject({ source: 'side-chat', sdkSessionId: 'native-fork' });
  h.sqlite!.exec("INSERT INTO orca_workers (id, team_id) VALUES ('worker', 'team')");
  await promoteSideChatLeadInDb('codex-local', 'team', 'worker');
  expect(await read()).toMatchObject({
    id: 'codex-local', source: 'desktop', sideChatPromoted: true, parentSessionId: 'cc-local',
    sdkSessionId: 'native-fork', orcaRole: 'lead', agentKind: 'codex',
  });
  const raw = h.sqlite!.prepare("SELECT source, side_chat_promoted FROM sessions WHERE id = 'codex-local'").get();
  expect(raw).toEqual({ source: 'side-chat', side_chat_promoted: 1 });
});

// Value: the existing single-session IPC read carries persisted switch attribution
// to remote task digests after a host restart, without another device-link RPC.
// Gap: previous tests covered the in-memory projection and DB reader separately.
// Minimal input: one post-clear agent_switch row and an empty runtime state; tier: db.
it('recovers route attribution through single-session read after restart', async () => {
  const content = JSON.stringify({
    fromAgentKind: 'cc', toAgentKind: 'codex',
    fromModel: 'claude-opus-4-6', toModel: 'gpt-5.6',
    fromProviderId: 'anthropic', toProviderId: 'openai',
    toAgentDeviceId: 'studio',
    attribution: { at: '2026-11-28T10:00:00.000Z', by: 'agent', reason: 'explicit' },
  });
  h.sqlite!.prepare("INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES ('switch-route', 'switch-route', 'codex-local', 'agent_switch', ?, 1000)")
    .run(content);
  clearSessionRuntimeControlState('codex-local');
  const read = () => h.handlers.get('local-db:sessions:get')!({}, 'codex-local');
  expect(await read()).toMatchObject({ runtimeLastRouteChange: {
    by: 'agent', reason: 'explicit',
    from: { agentKind: 'claude-code', model: 'claude-opus-4-6' },
    to: { agentKind: 'codex', model: 'gpt-5.6', agentDeviceId: 'studio' },
  } });
  // The host's in-memory clear fence must hide a stale DB row before the
  // cleared_at write finishes (or when that write fails).
  const { backgroundTurnPredatesSessionClear } = await import('../../../messagePersistBroadcaster.desktop.js');
  vi.mocked(backgroundTurnPredatesSessionClear).mockReturnValueOnce(true);
  expect(await read()).toMatchObject({ runtimeLastRouteChange: null });
  h.sqlite!.prepare("UPDATE sessions SET cleared_at = 1500 WHERE id = 'codex-local'").run();
  expect(await read()).toMatchObject({ runtimeLastRouteChange: null });
});

// DB tier: the remote preview must cover the owning project even when only one task
// is visible, and a confirmed ID can move or become protected before the host writes.
it('archives only still-eligible project members from a complete project preview', async () => {
  h.sqlite!.exec(`
    CREATE TABLE shared_task_events (shared_task_id TEXT, session_id TEXT, revision INTEGER,
      kind TEXT, terminal INTEGER, snapshot TEXT, recorded_at INTEGER,
      PRIMARY KEY (shared_task_id, kind, revision));
    CREATE TABLE im_bindings (target_session_id TEXT);
    INSERT INTO im_bindings VALUES ('attached');
    UPDATE sessions SET workspace_kind = 'project' WHERE id = 'cc-local';
    UPDATE sessions SET working_dir='/old/dir' WHERE id='cc-remote';
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1001)
      INSERT INTO sessions(id,working_dir,workspace_kind,created_at,updated_at)
        SELECT 'other-'||i, '/other', 'project', 2, 2 FROM n;
  `);
  Object.assign(h.client!, { tx: async (name: string, args: { sessionId?: string }) => {
    if (args.sessionId === 'racing') h.sqlite!.prepare('UPDATE sessions SET pinned_at=3 WHERE id=?').run('racing');
    return runDbTransaction(h.sqlite!, { name, args });
  } });
  const insert = h.sqlite!.prepare("INSERT INTO sessions(id, working_dir, workspace_kind, created_at, updated_at) VALUES (?, '/old/dir', 'project', 1, 1)");
  for (const id of ['moved', 'busy', 'pinned', 'attached', 'later-pinned', 'racing']) insert.run(id);
  h.sqlite!.exec("UPDATE sessions SET pinned_at=1 WHERE id='pinned'");
  const invoke = h.handlers.get('local-db:sessions:project-archive')!;
  const scope = { directory: '/old/dir', action: 'archive' };
  const preview = await invoke({}, { ...scope, operation: 'preview' });
  expect(preview).toHaveLength(7);
  expect(preview).toEqual(expect.arrayContaining(['busy', 'pinned', 'attached'].map(id =>
    expect.objectContaining({ id, blocked: id === 'busy' ? 'running' : id }))));
  h.sqlite!.exec("UPDATE sessions SET working_dir='/other' WHERE id='moved'; UPDATE sessions SET pinned_at=2 WHERE id='later-pinned'");
  const apply = (id: string) => invoke({}, { ...scope, operation: 'apply', sessionId: id });
  expect(await apply('moved')).toBe('changed');
  expect(await apply('later-pinned')).toBe('pinned');
  expect(await apply('attached')).toBe('attached');
  expect(await apply('busy')).toBe('running');
  await expect(apply('racing')).rejects.toThrow(/Project task changed/);
  expect(await apply('cc-local')).toBe('updated');
  expect(await apply('cc-local')).toBe('changed');
  expect(h.requestRecycle).toHaveBeenCalledWith('cc-local', expect.any(Array));
  expect(h.sqlite!.prepare("SELECT id FROM sessions WHERE status='archived'").all()).toEqual([{ id: 'cc-local' }]);
  insert.run('keep-files');
  const removal = { ...scope, action: 'archiveOnRemoval', operation: 'apply', sessionId: 'keep-files' };
  await expect(invoke({}, { ...removal, remoteHostId: 'ssh' })).rejects.toThrow('Invalid project archive action');
  expect(await invoke({}, removal)).toBe('updated');
  expect(h.requestRecycle).toHaveBeenCalledWith('keep-files', expect.any(Array), 'keep');
  expect(h.sqlite!.prepare('SELECT status FROM sessions WHERE id=?').get('keep-files')).toEqual({ status: 'archived' });
});

describe('local-db:sessions:update handler wiring', () => {
  // #14797: a restored on-disk record must admit the next terminal DB write.
  it.each(['archived', 'deleted'])('commits %s after a clean worktree restore', async (status) => {
    const { set } = await import('../../../worktree/worktreeStore.js');
    const { newRecycleRecord, readRecycleRecord, writeRecycleRecord } = await import('../../../worktree/recycleJournal.js');
    const { requestWorktreeRecycle } = await import('../../../worktree/managedRecycle.js');
    const name = 'restored-checkout';
    const checkout = path.join(h.userDataDir!, '.cindy-worktrees', name);
    await mkdir(checkout, { recursive: true });
    const meta = { name, path: checkout, baseRepo: h.userDataDir!, sessionId: 'codex-local',
      branch: `cindy/${name}`, sourceBranch: 'main', createdAt: new Date().toISOString(), generation: 'before-restore' };
    const record = await newRecycleRecord(meta);
    const ref = `refs/cindy/worktree-recovery/${record.id}/e8052c23-607d-4a59-a02e-5e97b0a6319c`;
    const head = '1'.repeat(40);
    await writeRecycleRecord({ ...record, phase: 'restored', restoredGeneration: 'after-restore',
      discardedSnapshot: { ref, commit: '2'.repeat(40) },
      snapshot: { ref: `${ref}-head`, head, commit: head, tree: head, indexTree: head, indexHash: head, untracked: true } });
    await set(meta.sessionId, { ...meta, generation: 'after-restore' }, undefined, { syncDb: false });
    h.sqlite!.prepare('UPDATE sessions SET working_dir=?, worktree_path=? WHERE id=?').run(checkout, checkout, meta.sessionId);
    setSessionWorktreeRecycle(requestWorktreeRecycle);
    if (status === 'deleted') {
      const journal = path.join(h.userDataDir!, 'worktree-recycle', `${record.id}.json`);
      const valid = await readFile(journal, 'utf8');
      const damaged = JSON.parse(valid);
      delete damaged.snapshot.commit;
      delete damaged.snapshot.head;
      const badCommit = JSON.parse(valid);
      badCommit.discardedSnapshot.commit = 'invalid';
      const badRef = JSON.parse(valid);
      badRef.discardedSnapshot.ref = 'refs/heads/main';
      badRef.snapshot.ref = 'refs/heads/main-head';
      for (const invalid of [damaged, badCommit, badRef]) {
        const bytes = JSON.stringify(invalid);
        await writeFile(journal, bytes);
        await expect(invokeUpdate(meta.sessionId, { status })).rejects.toThrow();
        expect(h.sqlite!.prepare('SELECT status FROM sessions WHERE id=?').get(meta.sessionId)).toEqual({ status: 'active' });
        expect(await readFile(journal, 'utf8')).toBe(bytes);
      }
      await writeFile(journal, valid);
    }
    await invokeUpdate(meta.sessionId, { status });
    expect(h.sqlite!.prepare('SELECT status FROM sessions WHERE id=?').get(meta.sessionId)).toEqual({ status });
    expect(await readRecycleRecord(checkout)).toMatchObject({ phase: 'pending', generation: 'after-restore' });
  });
  // #10546 review, db tier: the ordinary restore/engine tests missed patch-meta's
  // production transaction branch used by archive undo. Minimal input: one old
  // archived task and an async retention save. Activation must wait for the save;
  // failure or revocation during that await must leave the task archived.
  it('waits for restore retention before activating through the patch-meta transaction', async () => {
    h.sqlite!.prepare("UPDATE sessions SET status = 'archived' WHERE id = ?").run('codex-local');
    Object.assign(h.client!, { tx: async (name: string, args: unknown) => runDbTransaction(h.sqlite!, { name, args }) });
    let entered!: () => void;
    const saving = new Promise<void>(resolve => { entered = resolve; });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const retain = vi.fn(async (ids, db) => {
      expect(ids).toEqual(['codex-local']);
      expect(db).toBe(h.db);
      entered();
      await gate;
    });
    setSessionRestoreObserver(retain);
    const restoring = patchSessionMetaInDb('codex-local', { status: 'active' });
    try {
      expect(await Promise.race([saving.then(() => 'saving'), restoring.then(() => 'restored')])).toBe('saving');
      expect(h.sqlite!.prepare('SELECT status FROM sessions WHERE id = ?').get('codex-local')).toEqual({ status: 'archived' });
      expect(h.tapWindowBroadcast).not.toHaveBeenCalled();
    } finally {
      release();
      await restoring;
    }
    expect(retain).toHaveBeenCalledOnce();
    expect(h.sqlite!.prepare('SELECT status FROM sessions WHERE id = ?').get('codex-local')).toEqual({ status: 'active' });
  });

  it.each(['persistence', 'owner', 'cancel', 'condition'] as const)(
    'does not activate through the patch-meta transaction after a retention %s failure', async failure => {
      h.sqlite!.prepare("UPDATE sessions SET status = 'archived' WHERE id = ?").run('codex-local');
      Object.assign(h.client!, { tx: async (name: string, args: unknown) => runDbTransaction(h.sqlite!, { name, args }) });
      h.captureOwnerScope = true;
      const controller = new AbortController();
      let current = true;
      setSessionRestoreObserver(async () => {
        if (failure === 'persistence') throw new Error('RETENTION_WRITE_FAILED');
        if (failure === 'owner') h.ownerCurrent = false;
        if (failure === 'cancel') controller.abort();
        if (failure === 'condition') current = false;
      });
      await expect(patchSessionMetaInDb('codex-local', { status: 'active' }, {
        signal: controller.signal,
        beforeWrite: () => { if (!current) throw new Error('TASK_ARCHIVE_SCOPE_CHANGED'); },
      })).rejects.toThrow('PRECONDITION_FAILED');
      expect(h.sqlite!.prepare('SELECT status FROM sessions WHERE id = ?').get('codex-local')).toEqual({ status: 'archived' });
      expect(h.tapWindowBroadcast).not.toHaveBeenCalled();
    },
  );

  // Terminal lifecycle through both real public handlers: an ordinary fork survives,
  // but a hidden side chat must not remain running after its parent becomes unreachable (unit).
  it.each([invokeUpdate, invokePatchMeta])('deletes dependent side chats without deleting ordinary forks (%#)', async update => {
    // Unit, #6529: use the real terminal transaction so post-commit cleanup and
    // broadcasts cannot depend on writing a deleted child a second time.
    h.sqlite!.exec(`CREATE TABLE shared_task_events (shared_task_id TEXT, session_id TEXT,
      revision INTEGER, kind TEXT, terminal INTEGER, snapshot TEXT, recorded_at INTEGER,
      PRIMARY KEY (shared_task_id, kind, revision))`);
    Object.assign(h.client!, { tx: async (name: string, args: unknown) => runDbTransaction(h.sqlite!, { name, args }) });
    h.sqlite!.prepare("UPDATE sessions SET parent_session_id = 'cc-local', source = 'side-chat' WHERE id = 'codex-local'").run();
    h.sqlite!.prepare("UPDATE sessions SET parent_session_id = 'cc-local' WHERE id = 'pi-local'").run();
    // The real terminal transaction also owns private state; include its schema
    // instead of masking missing-table failures as worktree errors.
    for (const id of ['cc-local', 'codex-local', 'pi-local']) {
      h.sqlite!.prepare("INSERT INTO messages (id,client_id,session_id,role,content,created_at) VALUES (?,?,?,'assistant','{}',1)").run(id, id, id);
      h.sqlite!.prepare("INSERT INTO mcp_app_view_states VALUES (?,?, 'fixture','revision',NULL,'{}',2)").run(id, id);
    }
    await update('cc-local', { status: 'deleted' });
    expect(h.sqlite!.prepare('SELECT session_id FROM mcp_app_view_states').all()).toEqual([{ session_id: 'pi-local' }]);
    expect(h.sqlite!.prepare('SELECT status FROM sessions WHERE id = ?').get('codex-local')).toEqual({ status: 'deleted' });
    expect(h.sqlite!.prepare('SELECT status FROM sessions WHERE id = ?').get('pi-local')).toEqual({ status: 'active' });
    expect(h.runtimeCleanup).toHaveBeenCalledWith('codex-local');
    expect(h.runtimeCleanup).not.toHaveBeenCalledWith('pi-local');
    expect(h.tapWindowBroadcast).toHaveBeenCalledWith('local-db:sessions:patched', {
      sessionId: 'codex-local', patch: { status: 'deleted' },
    });
  });
  it.each([invokeUpdate, invokePatchMeta])(
    'clears only the deleted task from event-backed app attention (%#)',
    async (update) => {
      // These tasks have not entered a renderer catalog projection yet.
      markSessionNeedsAttention('cc-local');
      markSessionNeedsAttention('codex-local');
      expect(getAttentionCount()).toBe(2);

      await update('cc-local', { status: 'deleted' });
      expect(getAttentionCount()).toBe(1);
      await update('codex-local', { status: 'deleted' });
      expect(getAttentionCount()).toBe(0);
      if (process.platform !== 'win32') expect(h.setBadgeCount).toHaveBeenLastCalledWith(0);
    },
  );

  it.each([invokeUpdate, invokePatchMeta])(
    'retains attention when deletion fails or the task is missing (%#)',
    async (update) => {
      markSessionNeedsAttention('cc-local');
      markSessionNeedsAttention('missing');
      h.sqlite!.exec(`CREATE TRIGGER reject_delete BEFORE UPDATE OF status ON sessions
        WHEN NEW.status = 'deleted' BEGIN SELECT RAISE(ABORT, 'write failed'); END`);
      await expect(update('cc-local', { status: 'deleted' })).rejects.toThrow('PRECONDITION_FAILED');
      expect(h.sqlite!.prepare('SELECT status FROM sessions WHERE id = ?').get('cc-local'))
        .toEqual({ status: 'active' });
      await expect(update('missing', { status: 'deleted' })).rejects.toThrow('NOT_FOUND');
      expect(getAttentionCount()).toBe(2);
    },
  );

  it.each([invokeUpdate, invokePatchMeta])(
    "does not clear a new owner's attention after an in-flight deletion (%#)",
    async (update) => {
      markSessionNeedsAttention('cc-local');
      h.captureOwnerScope = true;
      h.routeLock.mockImplementationOnce(async (_sessionId, task) => {
        const result = await task();
        h.ownerCurrent = false;
        return result;
      });
      await update('cc-local', { status: 'deleted' });
      expect(getAttentionCount()).toBe(1);
    },
  );

  it('clears deleted Bot task attention only after its transaction succeeds', async () => {
    markSessionNeedsAttention('bot-task');
    markSessionNeedsAttention('other-task');
    h.commitBotProfileDeletion.mockRejectedValueOnce(new Error('write failed'));
    await expect(deleteBotProfileAndDetachSessionsInDb('bot', ['bot-task'], false))
      .rejects.toThrow('write failed');
    expect(getAttentionCount()).toBe(2);

    h.commitBotProfileDeletion.mockResolvedValueOnce({
      sessionIds: ['bot-task'],
      status: 'deleted',
      sessionStates: [{ id: 'bot-task', status: 'deleted', source: 'desktop' }],
    });
    await deleteBotProfileAndDetachSessionsInDb('bot', ['bot-task'], false);
    expect(getAttentionCount()).toBe(1);
  });

  it('preserves attention when Bot history is retained or the owner changes', async () => {
    markSessionNeedsAttention('bot-task');
    h.commitBotProfileDeletion.mockResolvedValueOnce({
      sessionIds: ['bot-task'],
      status: 'archived',
      sessionStates: [{ id: 'bot-task', status: 'archived', source: 'desktop' }],
    });
    await deleteBotProfileAndDetachSessionsInDb('bot', ['bot-task'], true);
    expect(getAttentionCount()).toBe(1);

    h.captureOwnerScope = true;
    h.commitBotProfileDeletion.mockImplementationOnce(async () => {
      h.ownerCurrent = false;
      return {
        sessionIds: ['bot-task'],
        status: 'deleted',
        sessionStates: [{ id: 'bot-task', status: 'deleted', source: 'desktop' }],
      };
    });
    await deleteBotProfileAndDetachSessionsInDb('bot', ['bot-task'], false);
    expect(getAttentionCount()).toBe(1);
  });

  // #16278 / #10688: a single keepTaskHistory=true deletion commits mixed
  // per-session terminal states (blank canonical tasks and hidden lanes stay
  // source='bot' and become 'deleted', interacted tasks become archived desktop
  // history, and project tasks retain their original source). Broadcasts and
  // attention clearing must follow each task's committed state.
  it('broadcasts and cleans up per-session committed states during Bot deletion', async () => {
    markSessionNeedsAttention('bot-blank');
    markSessionNeedsAttention('bot-used');
    markSessionNeedsAttention('bot-lane');
    h.commitBotProfileDeletion.mockResolvedValueOnce({
      sessionIds: ['bot-used', 'bot-blank', 'bot-lane', 'project-sched'],
      status: 'archived',
      sessionStates: [
        { id: 'bot-used', status: 'archived', source: 'desktop' },
        { id: 'bot-blank', status: 'deleted', source: 'bot' },
        { id: 'bot-lane', status: 'deleted', source: 'bot' },
        { id: 'project-sched', status: 'archived', source: 'scheduler' },
      ],
    });

    await deleteBotProfileAndDetachSessionsInDb(
      'bot',
      ['bot-used', 'bot-blank', 'bot-lane'],
      true,
      ['project-sched'],
    );

    const patches = h.tapWindowBroadcast.mock.calls
      .filter((call) => call[0] === 'local-db:sessions:patched')
      .map((call) => call[1] as { sessionId?: string; patch?: Record<string, unknown> });
    expect(patches).toEqual(
      expect.arrayContaining([
        { sessionId: 'bot-used', patch: { status: 'archived', source: 'desktop' } },
        { sessionId: 'bot-blank', patch: { status: 'deleted', source: 'bot' } },
        { sessionId: 'bot-lane', patch: { status: 'deleted', source: 'bot' } },
        { sessionId: 'project-sched', patch: { status: 'archived', source: 'scheduler' } },
      ]),
    );
    // Only soft-deleted sessions clear attention; retained archived history keeps it.
    expect(getAttentionCount()).toBe(1);
  });

  it('rechecks window trust for both movement broadcasts after navigation', async () => {
    const trusted = {
      trusted: true,
      isDestroyed: vi.fn(() => false),
      webContents: { send: vi.fn() },
    };
    const auxiliary = {
      trusted: false,
      isDestroyed: vi.fn(() => false),
      webContents: { send: vi.fn() },
    };
    h.windows = [trusted, auxiliary];
    await invokeUpdate('codex-local', { workingDir: '/new/dir', workspaceKind: 'project' });
    expect(trusted.webContents.send).toHaveBeenCalledWith('local-db:recent-workdirs:changed', {
      path: '/new/dir',
    });
    expect(trusted.webContents.send).toHaveBeenCalledWith(
      'local-db:sessions:patched',
      expect.objectContaining({ sessionId: 'codex-local' }),
    );
    expect(auxiliary.webContents.send).not.toHaveBeenCalled();

    trusted.webContents.send.mockClear();
    trusted.trusted = false;
    await invokeUpdate('codex-local', { workingDir: '/another/dir', workspaceKind: 'project' });
    await invokeUpdate('codex-local', { workspaceKind: 'dialogue' });
    expect(trusted.webContents.send).not.toHaveBeenCalled();
    expect(auxiliary.webContents.send).not.toHaveBeenCalled();
    expect(h.tapWindowBroadcast).toHaveBeenCalledWith(
      'local-db:sessions:patched',
      expect.objectContaining({ sessionId: 'codex-local' }),
    );
  });

  it('isolates device-link and renderer failures while broadcasting a session patch', () => {
    const failedWindowSend = vi.fn(() => {
      throw new Error('window closed');
    });
    const healthyWindowSend = vi.fn();
    h.tapWindowBroadcast.mockImplementationOnce(() => {
      throw new Error('tap unavailable');
    });
    h.windows = [
      { isDestroyed: vi.fn(() => false), webContents: { send: failedWindowSend } },
      { isDestroyed: vi.fn(() => false), webContents: { send: healthyWindowSend } },
    ];

    expect(() =>
      broadcastSessionPatched('s-projection', {
        contextTokens: 0,
        contextWindow: 272_000,
      }),
    ).not.toThrow();
    expect(failedWindowSend).toHaveBeenCalledOnce();
    expect(healthyWindowSend).toHaveBeenCalledWith('local-db:sessions:patched', {
      sessionId: 's-projection',
      patch: { contextTokens: 0, contextWindow: 272_000 },
    });
  });

  it('rejects new SSH writable roots because the picker is not on the remote filesystem', async () => {
    await expect(
      invokeCreate({
        id: 'ssh-forged',
        agentKind: 'codex',
        workingDir: '/remote/repo',
        remoteHostId: 'host-1',
        writableDirs: ['/remote/outside'],
      }),
    ).rejects.toThrow(/can only be revoked/i);
    expect(
      h.sqlite!.prepare('SELECT id FROM sessions WHERE id = ?').get('ssh-forged'),
    ).toBeUndefined();
  });

  it('rejects renderer-side directory grant writes outside the atomic maker handlers', async () => {
    await expect(invokeUpdate('cc-local', { writableDirs: ['/forged'] })).rejects.toThrow(
      /maker:set-\*-dirs/i,
    );
    await expect(invokeUpdate('cc-local', { extraDirs: ['/forged-read'] })).rejects.toThrow(
      /maker:set-\*-dirs/i,
    );
  });

  it('recovers cleanup only for deleted parent tasks after restart', async () => {
    const userData = h.userDataDir!;
    const parentRoot = path.join(userData, 'pi-agent-home', 'runtime', 'pi-subagent-runs');
    await Promise.all([
      mkdir(path.join(parentRoot, 'codex-local'), { recursive: true }),
      mkdir(path.join(parentRoot, 'cc-local'), { recursive: true }),
    ]);
    h.sqlite!.prepare("UPDATE sessions SET status = 'deleted' WHERE id = ?").run('codex-local');

    await resumeDeletedPiSubagentCleanup();
    await vi.waitFor(() => {
      expect(h.stopAndRemovePiSubagentRuns).toHaveBeenCalledTimes(1);
    });
    expect(h.stopAndRemovePiSubagentRuns).toHaveBeenCalledWith(
      path.join(parentRoot, 'codex-local'),
    );
    expect(h.stopAndRemovePiSubagentRuns).not.toHaveBeenCalledWith(
      path.join(parentRoot, 'cc-local'),
    );
    expect(h.writePiSubagentDeletedTombstone).toHaveBeenCalledWith(
      path.join(userData, 'pi-agent-home'),
      'codex-local',
    );
    expect(h.writePiSubagentDeletedTombstone.mock.invocationCallOrder[0]!).toBeLessThan(
      h.stopAndRemovePiSubagentRuns.mock.invocationCallOrder[0]!,
    );
  });

  it('reviving a deleted IM session cancels pending cleanup and clears the tombstone', async () => {
    const userData = h.userDataDir!;
    const agentHome = path.join(userData, 'pi-agent-home');
    h.writePiSubagentDeletedTombstone.mockImplementation(
      async () =>
        new Promise((resolve) => {
          setTimeout(resolve, 40);
        }),
    );
    h.sqlite!.prepare("UPDATE sessions SET status = 'deleted' WHERE id = ?").run('pi-local');

    await resumeDeletedPiSubagentCleanup();
    await retireDeletedPiSubagentState('pi-local');
    await new Promise((resolve) => setTimeout(resolve, 80));

    expect(h.clearPiSubagentDeletedTombstone).toHaveBeenCalledWith(agentHome, 'pi-local');
    expect(h.stopAndRemovePiSubagentRuns).not.toHaveBeenCalled();
  });

  it('recovers tombstones for deleted PI tasks that never grew a run root', async () => {
    const userData = h.userDataDir!;
    const agentHome = path.join(userData, 'pi-agent-home');
    h.sqlite!.prepare("UPDATE sessions SET status = 'deleted' WHERE id = ?").run('pi-local');

    await resumeDeletedPiSubagentCleanup();
    await vi.waitFor(() => {
      expect(h.writePiSubagentDeletedTombstone).toHaveBeenCalledWith(agentHome, 'pi-local');
      expect(h.stopAndRemovePiSubagentRuns).toHaveBeenCalledWith(
        path.join(agentHome, 'runtime', 'pi-subagent-runs', 'pi-local'),
      );
    });
    expect(h.writePiSubagentDeletedTombstone).not.toHaveBeenCalledWith(agentHome, 'cc-local');
  });

  it('writes the deleted-task tombstone even while this process never loaded the parent', async () => {
    // Codex P1: another supported instance sharing userData can still have the
    // parent PI alive. A local Maker miss is not proof that no launcher exists.
    const userData = h.userDataDir!;
    const agentHome = path.join(userData, 'pi-agent-home');
    const parentRoot = path.join(agentHome, 'runtime', 'pi-subagent-runs');
    await mkdir(path.join(parentRoot, 'codex-local'), { recursive: true });
    h.sqlite!.prepare("UPDATE sessions SET status = 'deleted' WHERE id = ?").run('codex-local');
    h.getMakerIfReady.mockReturnValue(null);

    await resumeDeletedPiSubagentCleanup();
    await vi.waitFor(() => {
      expect(h.writePiSubagentDeletedTombstone).toHaveBeenCalledWith(agentHome, 'codex-local');
      expect(h.stopAndRemovePiSubagentRuns).toHaveBeenCalledTimes(1);
    });
    expect(h.writePiSubagentDeletedTombstone.mock.invocationCallOrder[0]!).toBeLessThan(
      h.stopAndRemovePiSubagentRuns.mock.invocationCallOrder[0]!,
    );
  });

  it('raises the deleted-task tombstone while the local parent is still closing', async () => {
    const userData = h.userDataDir!;
    const agentHome = path.join(userData, 'pi-agent-home');
    const runRoot = path.join(agentHome, 'runtime', 'pi-subagent-runs', 'codex-local');
    await mkdir(runRoot, { recursive: true });
    h.sqlite!.prepare("UPDATE sessions SET status = 'deleted' WHERE id = ?").run('codex-local');
    h.getMakerIfReady.mockReturnValue({
      isSessionAlive: () => true,
      closeSession: vi.fn(async () => undefined),
    });

    await resumeDeletedPiSubagentCleanup();
    await vi.waitFor(() => {
      expect(h.writePiSubagentDeletedTombstone).toHaveBeenCalledWith(agentHome, 'codex-local');
    });
    expect(h.stopAndRemovePiSubagentRuns).not.toHaveBeenCalled();
  });

  it('does not run the conclusive scan when the deleted-task tombstone cannot be written', async () => {
    const userData = h.userDataDir!;
    const parentRoot = path.join(userData, 'pi-agent-home', 'runtime', 'pi-subagent-runs');
    await mkdir(path.join(parentRoot, 'codex-local'), { recursive: true });
    h.sqlite!.prepare("UPDATE sessions SET status = 'deleted' WHERE id = ?").run('codex-local');
    h.writePiSubagentDeletedTombstone.mockRejectedValue(new Error('disk full'));

    await resumeDeletedPiSubagentCleanup();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(h.stopAndRemovePiSubagentRuns).not.toHaveBeenCalled();
  });

  it('will not run the conclusive scan while the deleted task is still loaded', async () => {
    // The scan ends by finding an empty run root and deleting it. Only the
    // parent PI process can launch a durable Subagent, so while it is alive a
    // launch can enter *after* that scan — recreating the root and spawning a
    // detached runner on the deleted task's credentials, with cleanup already
    // reporting success and its retry timer thrown away.
    const userData = h.userDataDir!;
    const runRoot = path.join(
      userData,
      'pi-agent-home',
      'runtime',
      'pi-subagent-runs',
      'codex-local',
    );
    await mkdir(runRoot, { recursive: true });
    h.sqlite!.prepare("UPDATE sessions SET status = 'deleted' WHERE id = ?").run('codex-local');

    let alive = true;
    // A close that does not confirm termination leaves the session in `error`,
    // which still reads as alive — the case the gate has to keep refusing on.
    const closeSession = vi.fn(async () => undefined);
    h.getMakerIfReady.mockReturnValue({ isSessionAlive: () => alive, closeSession });

    await resumeDeletedPiSubagentCleanup();
    // Twice, so the gate is pinned to *every* attempt rather than the first:
    // the backoff retry re-enters the same body, and a parent that was alive
    // when one attempt gave up is exactly the case the later ones must recheck.
    await vi.waitFor(
      () => {
        expect(closeSession.mock.calls.length).toBeGreaterThanOrEqual(2);
      },
      { timeout: 5_000 },
    );
    expect(closeSession).toHaveBeenCalledWith('codex-local');
    // Nothing was scanned or removed while the launcher could still fire.
    expect(h.stopAndRemovePiSubagentRuns).not.toHaveBeenCalled();
    expect(existsSync(runRoot)).toBe(true);

    // The parent finally goes away; the backoff retry re-runs the same gate.
    alive = false;
    await vi.waitFor(
      () => {
        expect(h.stopAndRemovePiSubagentRuns).toHaveBeenCalledWith(runRoot);
      },
      { timeout: 5_000 },
    );
  }, 20_000);

  it('leaves no runner behind when a launch races the scan of a deleted task', async () => {
    // The timing the finding describes, end to end: parent alive at cleanup
    // time, and a launch entering the moment the scan declares the root empty.
    const userData = h.userDataDir!;
    const runRoot = path.join(
      userData,
      'pi-agent-home',
      'runtime',
      'pi-subagent-runs',
      'codex-local',
    );
    await mkdir(runRoot, { recursive: true });
    h.sqlite!.prepare("UPDATE sessions SET status = 'deleted' WHERE id = ?").run('codex-local');

    const spawnedRunDir = path.join(runRoot, '123e4567-e89b-42d3-a456-426614174090');
    let alive = true;
    h.getMakerIfReady.mockReturnValue({
      isSessionAlive: () => alive,
      // Closing the parent is what actually ends the launcher. The run it had
      // already published its intent for is still on disk — that one the scan
      // can see, and must stop.
      closeSession: vi.fn(async () => {
        await mkdir(spawnedRunDir, { recursive: true });
        alive = false;
      }),
    });
    h.stopAndRemovePiSubagentRuns.mockImplementation(async (root: string) => {
      const entries = await readdir(root).catch(() => [] as string[]);
      await rm(root, { recursive: true, force: true });
      // An empty root is the conclusive verdict — and while the parent lives,
      // a launch lands in exactly the window that verdict just opened.
      if (entries.length === 0 && alive) await mkdir(spawnedRunDir, { recursive: true });
      return true;
    });

    await resumeDeletedPiSubagentCleanup();
    await vi.waitFor(() => {
      expect(h.stopAndRemovePiSubagentRuns).toHaveBeenCalled();
    });

    // The call starts asynchronous removal; wait for its result before checking disk state.
    await h.stopAndRemovePiSubagentRuns.mock.results[0]!.value;

    // Cleanup reported success, so nothing will look at this task again: the
    // root has to be genuinely gone, with no orphan inside it.
    expect(existsSync(spawnedRunDir)).toBe(false);
    expect(existsSync(runRoot)).toBe(false);
  }, 20_000);

  it('does not resurrect a deleted task through the generic status writer', async () => {
    h.sqlite!.prepare("UPDATE sessions SET status = 'deleted' WHERE id = ?").run('codex-local');

    await expect(invokeUpdate('codex-local', { status: 'active' })).rejects.toThrow(
      '[PRECONDITION_FAILED]',
    );

    const persisted = h
      .sqlite!.prepare('SELECT status FROM sessions WHERE id = ?')
      .get('codex-local') as { status: string };
    expect(persisted.status).toBe('deleted');
    expect(h.tapWindowBroadcast).not.toHaveBeenCalled();
    expect(h.routeLock).toHaveBeenCalledWith('codex-local', expect.any(Function));
  });

  it.each([false, true])('restores and broadcasts without reacquiring a held direct-send lease (held: %s)', async routeLockHeld => {
    h.sqlite!.prepare("UPDATE sessions SET status = 'archived' WHERE id = ?").run('codex-local');
    // A lease is already held outside ALS by direct send. Any re-entry would
    // deadlock; the ordinary composer still acquires this route lock once.
    h.routeLock.mockClear();
    await restoreArchivedSessionForSend('codex-local', { routeLockHeld });
    expect(h.sqlite!.prepare('SELECT status FROM sessions WHERE id = ?').get('codex-local')).toEqual({ status: 'active' });
    expect(h.routeLock).toHaveBeenCalledTimes(routeLockHeld ? 0 : 1);
    expect(h.tapWindowBroadcast).toHaveBeenCalledWith('local-db:sessions:patched', expect.objectContaining({
      sessionId: 'codex-local', patch: { status: 'active', archivedAt: null, snoozedUntil: null, snoozedAt: null },
    }));
  });

  // PR #6403 P1: entry-time abort tests missed cancellation during DB awaits.
  // Run the production restore/writer against SQLite, interrupting its read
  // continuations or the issued write. DB tier; no timers or copied handler.
  it.each(['initial-read', 'lifecycle-read', 'issued-write'] as const)(
    'honors the restore commit boundary when cancelled at %s', async stage => {
      h.sqlite!.prepare("UPDATE sessions SET status = 'archived' WHERE id = ?").run('codex-local');
      const controller = new AbortController();
      const prepare = h.sqlite!.prepare.bind(h.sqlite!);
      const interrupted = vi.spyOn(h.sqlite!, 'prepare').mockImplementation(sql => {
        const selected = stage === 'initial-read' ? sql.startsWith('select "status", "source"')
          : stage === 'lifecycle-read' ? sql.startsWith('select "source" from "sessions"')
          : sql.startsWith('update "sessions"');
        if (selected) queueMicrotask(() => controller.abort());
        return prepare(sql);
      });
      try {
        const restoring = restoreArchivedSessionForSend('codex-local', { routeLockHeld: true, signal: controller.signal });
        if (stage === 'issued-write') await restoring;
        else await expect(restoring).rejects.toThrow('Session send aborted');
        expect(controller.signal.aborted).toBe(true);
        expect(h.sqlite!.prepare('SELECT status FROM sessions WHERE id = ?').get('codex-local'))
          .toEqual({ status: stage === 'issued-write' ? 'active' : 'archived' });
        if (stage === 'issued-write') expect(h.tapWindowBroadcast).toHaveBeenCalled();
        else expect(h.tapWindowBroadcast).not.toHaveBeenCalled();
      } finally { interrupted.mockRestore(); }
    },
  );

  it.each(['deleted', 'bot', 'worker', 'remote-worker'] as const)('does not restore %s tasks through ordinary send', async kind => {
    h.sqlite!.prepare('UPDATE sessions SET status = ?, source = ?, orca_role = ?, orca_remote_lead = ? WHERE id = ?')
      .run(kind === 'deleted' ? 'deleted' : 'archived', kind === 'bot' ? 'bot' : 'desktop',
        kind === 'worker' ? 'worker' : null, kind === 'remote-worker' ? '{}' : null, 'codex-local');
    await expect(restoreArchivedSessionForSend('codex-local')).rejects.toThrow(
      kind === 'deleted' ? '[NOT_FOUND]' : '[PRECONDITION_FAILED]',
    );
    expect(h.sqlite!.prepare('SELECT status FROM sessions WHERE id = ?').get('codex-local'))
      .toEqual({ status: kind === 'deleted' ? 'deleted' : 'archived' });
    expect(h.tapWindowBroadcast).not.toHaveBeenCalled();
  });

  it('does not write or broadcast for an already active task', async () => {
    await restoreArchivedSessionForSend('codex-local');
    expect(h.tapWindowBroadcast).not.toHaveBeenCalled();
  });

  it('rechecks task status after acquiring the route lock', async () => {
    h.sqlite!.prepare("UPDATE sessions SET status = 'archived' WHERE id = ?").run('codex-local');
    h.routeLock.mockImplementationOnce(async (_id, task) => {
      h.sqlite!.prepare("UPDATE sessions SET status = 'deleted' WHERE id = ?").run('codex-local');
      return task();
    });
    await expect(restoreArchivedSessionForSend('codex-local')).rejects.toThrow('[NOT_FOUND]');
    expect(h.tapWindowBroadcast).not.toHaveBeenCalled();
  });

  it('does not restore after the task owner changes', async () => {
    h.captureOwnerScope = true;
    h.ownerCurrent = false;
    h.sqlite!.prepare("UPDATE sessions SET status = 'archived' WHERE id = ?").run('codex-local');
    await expect(restoreArchivedSessionForSend('codex-local')).rejects.toThrow('Task owner changed');
    expect(h.sqlite!.prepare('SELECT status FROM sessions WHERE id = ?').get('codex-local')).toEqual({ status: 'archived' });
  });

  it('keeps the last legal sessions.effort when a fixed-effort model switch patches null', async () => {
    await persistSessionFields('pi-local', {
      model: 'x-ai-grok/grok-4.6',
      effort: null,
      fastMode: false,
    });

    const persisted = h
      .sqlite!.prepare('SELECT model, effort, fast_mode FROM sessions WHERE id = ?')
      .get('pi-local') as { model: string; effort: string; fast_mode: number };
    expect(persisted).toEqual({
      model: 'x-ai-grok/grok-4.6',
      effort: 'high',
      fast_mode: 0,
    });
  });

  it('rejects an out-of-range task context window budget instead of silently clearing it', async () => {
    // 与隧道入口同口径：<1000 会被 normalize 变成 null（等于静默清掉用户预算），
    // 超大值会被静默夹到上限；调用方却收到成功回包。宁可显式拒绝。
    await expect(invokeUpdate('cc-local', { contextWindowBudget: 999 })).rejects.toThrow(
      /contextWindowBudget must be null or an integer/,
    );
    await expect(invokeUpdate('cc-local', { contextWindowBudget: 300_000.5 })).rejects.toThrow(
      /contextWindowBudget must be null or an integer/,
    );
    await expect(invokeUpdate('cc-local', { contextWindowBudget: 100_000_001 })).rejects.toThrow(
      /contextWindowBudget must be null or an integer/,
    );
    // A string, and nothing written or broadcast for any refused value (the check runs before both;
    // the Node Host's /sessions/update runs the same check, assertSessionContextWindowBudgetPatch).
    const rowBefore = JSON.stringify(h.sqlite!.prepare('SELECT * FROM sessions WHERE id = ?').get('cc-local'));
    await expect(invokeUpdate('cc-local', { contextWindowBudget: '300000' })).rejects.toThrow(
      /^\[INVALID_PARAMS\] contextWindowBudget must be null or an integer within \[/,
    );
    expect(JSON.stringify(h.sqlite!.prepare('SELECT * FROM sessions WHERE id = ?').get('cc-local'))).toBe(rowBefore);
    expect(isSessionContextWindowBudgetCustomized('cc-local')).toBe(false);
    expect(h.tapWindowBroadcast).not.toHaveBeenCalled();
  });

  it('persists null and an in-range task context window budget', async () => {
    // 任务窗口预算不是会话列（没有 context_window_budget 列），而是 main 侧偏好文件里的
    // 条目：这里读写它自己的 store（路径由 electron 的 userData mock 指到临时目录）。
    await invokeUpdate('cc-local', { contextWindowBudget: 300_000 });
    expect(readSessionContextWindowBudget('cc-local')).toBe(300_000);
    expect(isSessionContextWindowBudgetCustomized('cc-local')).toBe(true);

    await invokeUpdate('cc-local', { contextWindowBudget: null });
    expect(readSessionContextWindowBudget('cc-local')).toBeNull();
    expect(isSessionContextWindowBudgetCustomized('cc-local')).toBe(false);
  });

  it('keeps the row update when the budget store refuses to write', async () => {
    // 偏好文件不可读时 store 拒绝写（保留坏文件给人工修）。行更新与广播都已提交，
    // 预算失败不能带走同一个 patch 里的其它字段，也不能让 IPC 抛错盖掉已生效的改名
    // （GLM-5.3 独立审查，2026-10-24）。
    vi.mocked(writeSessionContextWindowBudget).mockImplementationOnce(() => {
      throw new Error('session context budget settings file is unreadable');
    });
    await expect(invokeUpdate('cc-local', {
      contextWindowBudget: 300_000,
      title: 'renamed-despite-budget-failure',
    })).resolves.toBeDefined();
    expect(readSessionContextWindowBudget('cc-local')).toBeNull();
  });

  it('fails a budget-only update when the budget store refuses to write', async () => {
    // 纯预算请求只有这一个意图：吞掉错误就是「看着成功、实际还是旧窗口」，
    // 用户想靠缩小窗口省钱时会被骗（Greptile P1，2026-10-24）。
    vi.mocked(writeSessionContextWindowBudget).mockImplementationOnce(() => {
      throw new Error('session context budget settings file is unreadable');
    });
    await expect(invokeUpdate('cc-local', { contextWindowBudget: 300_000 })).rejects.toThrow(
      /unreadable/,
    );
    expect(readSessionContextWindowBudget('cc-local')).toBeNull();
  });

  it('does not mirror a remote budget into the next account after an owner change', async () => {
    // 远程镜像落库（persistSessionFields）同样是 await 之后才写偏好文件：保存期间切账号，
    // 这条过期更新不得把预算写进新账号的文件（Greptile P1，2026-10-24）。
    h.captureOwnerScope = true;
    h.ownerCurrent = false;
    await persistSessionFields('pi-local', { contextWindowBudget: 300_000 });
    expect(readSessionContextWindowBudget('pi-local')).toBeNull();
  });

  it('does not write the context window budget into the next account after an owner change', async () => {
    // 偏好文件按「当前」账号的 userData 解析，而 DB 更新是 await 出来的：保存期间切账号
    // 时，过期请求不得把原任务的预算写进新账号的文件（Greptile P1，2026-10-24）。
    h.captureOwnerScope = true;
    h.ownerCurrent = false;
    await invokeUpdate('cc-local', { contextWindowBudget: 300_000 });
    expect(readSessionContextWindowBudget('cc-local')).toBeNull();
  });

  it.each(['model', 'harness'])('projects the saved owner choice during an automatic %s switch', async (kind) => {
    const baseline = JSON.stringify({ scopeId: 'run', agentKind: 'pi', model: 'owner-model',
      providerId: 'owner-provider', effort: 'high', fastMode: true });
    h.sqlite!.prepare('UPDATE sessions SET scheduled_model_baseline = ? WHERE id = ?').run(baseline, 'pi-local');
    const project = vi.fn((row: { scheduledModelBaseline?: string | null }) =>
      row.scheduledModelBaseline ? { model: 'owner-model' } : {});
    setSessionRuntimeProjector(project);
    try {
      if (kind === 'harness') {
        await applyAgentSwitchToSessionRow('pi-local', {
          agentKind: 'codex', model: 'automatic-model', providerId: null,
        });
      } else {
        await persistSessionFields('pi-local', { model: 'automatic-model' });
      }
      expect(project).toHaveBeenCalledWith(expect.objectContaining({
        model: 'automatic-model', scheduledModelBaseline: baseline,
      }));
      expect(h.tapWindowBroadcast).toHaveBeenCalledWith('local-db:sessions:patched', expect.objectContaining({
        sessionId: 'pi-local', patch: expect.objectContaining({ model: 'owner-model' }),
      }));
    } finally {
      setSessionRuntimeProjector(null);
    }
  });

  it('publishes the committed model when switching computers while keeping valid same-computer overrides', async () => {
    const sessionId = 'pi-local';
    const projection = createSessionRuntimeProjection({ broadcastSessionPatched });
    setSessionRuntimeProjector(createSessionRuntimeProjector({
      projectScheduledPreferences: projection.projectScheduledPreferences,
      runtimePluginsSelected: () => false,
    }));
    const shared = {
      agentDeviceId: 'shared-computer', agentKind: 'pi', model: 'shared-model',
      providerId: 'shared-provider', effort: 'high', fastMode: true,
    } as const;
    const local = {
      agentDeviceId: null, agentKind: 'pi', model: 'local-model',
      providerId: 'local-provider', effort: 'medium', fastMode: false,
    } as const;
    acceptSessionRuntimeMutation({ sessionId, source: 'fallback', profile: shared, deferred: false });
    try {
      await applyAgentSwitchToSessionRow(sessionId, {
        ...shared, model: 'saved-shared-model',
      });
      expect(h.tapWindowBroadcast).toHaveBeenLastCalledWith('local-db:sessions:patched', expect.objectContaining({
        sessionId, patch: expect.objectContaining({ runtimeEffective: shared }),
      }));

      await applyAgentSwitchToSessionRow(sessionId, local);
      const { agentDeviceId, ...localProfile } = local;
      expect(h.tapWindowBroadcast).toHaveBeenLastCalledWith('local-db:sessions:patched', expect.objectContaining({
        sessionId, patch: expect.objectContaining({
          agentDeviceId, model: local.model, providerId: local.providerId, runtimeEffective: localProfile,
        }),
      }));

      await projection.broadcastSessionRuntimeProjection(sessionId);
      expect(h.tapWindowBroadcast).toHaveBeenLastCalledWith('local-db:sessions:patched', expect.objectContaining({
        sessionId, patch: expect.objectContaining({ runtimeEffective: localProfile }),
      }));
      const row = await sessionQueries.selectSessionWithCount(getDbClient().drizzle, sessionId);
      expect(sessionToCamel(row!)).toMatchObject({ agentDeviceId: null, runtimeEffective: localProfile });
    } finally {
      setSessionRuntimeProjector(null);
      clearSessionRuntimeControlState(sessionId);
    }
  });

  // 2026-11-26: bound automation temporary switch across plugin engine and built-in harnesses.
  // Production entry: createSessionRuntimeProjector + projectScheduledPreferences + persistSessionFields.
  // Minimal failing input: a plugin-engine baseline projected as 'cc', or a built-in baseline skipped
  // while the row temporarily holds agent_kind='acp'. Unit tier.
  it('projects a saved plugin-engine baseline during a built-in override and vice versa', async () => {
    const sessionId = 'pi-local';
    const projection = createSessionRuntimeProjection({ broadcastSessionPatched });
    const projector = createSessionRuntimeProjector({
      projectScheduledPreferences: projection.projectScheduledPreferences,
      runtimePluginsSelected: () => false,
    });
    const acpBaseline = JSON.stringify({
      scopeId: 'acp-owner',
      agentKind: 'acp',
      agentDeviceId: null,
      model: 'gemini-4',
      providerId: 'acp-plugin:agy:agy',
      effort: 'high',
      fastMode: false,
      permissionMode: 'bypassPermissions',
    });
    expect(projector({
      id: sessionId,
      agentKind: 'codex',
      agentDeviceId: null,
      model: 'gpt-5.4',
      providerId: 'openai',
      effort: 'medium',
      fastMode: false,
      scheduledModelBaseline: acpBaseline,
    })).toMatchObject({
      agentKind: 'acp',
      model: 'gemini-4',
      providerId: 'acp-plugin:agy:agy',
      effort: 'high',
      fastMode: false,
      permissionMode: 'bypassPermissions',
      runtimeBaseline: null,
      runtimeEffective: null,
      runtimePending: null,
      runtimeBaselineRecoveryPending: false,
    });
    const builtinBaseline = JSON.stringify({
      scopeId: 'codex-owner',
      agentKind: 'codex',
      agentDeviceId: null,
      model: 'gpt-5.4',
      providerId: 'openai',
      effort: 'high',
      fastMode: true,
      permissionMode: 'acceptEdits',
    });
    expect(projector({
      id: sessionId,
      agentKind: 'acp' as unknown as Parameters<typeof projector>[0]['agentKind'],
      agentDeviceId: null,
      model: 'gemini-4',
      providerId: 'acp-plugin:agy:agy',
      effort: '',
      fastMode: false,
      scheduledModelBaseline: builtinBaseline,
    })).toMatchObject({
      agentKind: 'codex',
      model: 'gpt-5.4',
      providerId: 'openai',
      effort: 'high',
      fastMode: true,
      permissionMode: 'acceptEdits',
      runtimeBaselineRecoveryPending: true,
    });
  });

  it('rejects setting drift for retained Review tasks while preserving metadata edits', async () => {
    await expect(invokeUpdate('review-local', { effort: 'low' })).rejects.toThrow(
      /Review task settings are fixed/,
    );
    await invokeUpdate('review-local', { title: '审查记录' });

    const persisted = h
      .sqlite!.prepare('SELECT effort, title FROM sessions WHERE id = ?')
      .get('review-local') as { effort: string; title: string };
    expect(persisted).toEqual({ effort: 'high', title: '审查记录' });
  });

  it('keeps Bot metadata editable but rejects ordinary lifecycle writes', async () => {
    await invokeUpdate('bot-local', { title: 'Release Bot' });
    await expect(invokeUpdate('bot-local', { status: 'archived' })).rejects.toThrow(
      /Bot task lifecycle/,
    );

    const persisted = h
      .sqlite!.prepare('SELECT title, status FROM sessions WHERE id = ?')
      .get('bot-local') as { title: string; status: string };
    expect(persisted).toEqual({ title: 'Release Bot', status: 'active' });
  });

  // Group visibility must work through the real IPC guard, not only the worker transaction.
  it.each([['routine', 'routine:daily'], ['group', 'group:room:thread:root'], ['group', 'group:room:personal-digest']])('archives, restores and deletes listed %s tasks', async (role, routeKey) => {
    // 例行任务 / 渠道专线进入普通任务列表，生命周期与普通任务一致；主聊天仍由伙伴生命周期管理。
    h.sqlite!.exec(`CREATE TABLE shared_task_events (shared_task_id TEXT, session_id TEXT, revision INTEGER, kind TEXT, terminal INTEGER, snapshot TEXT, recorded_at INTEGER, PRIMARY KEY (shared_task_id, kind, revision))`);
    Object.assign(h.client!, { tx: async (name: string, args: unknown) => runDbTransaction(h.sqlite!, { name, args }) });
    const link = h.sqlite!.prepare('INSERT INTO bot_session_links(session_id, bot_id, role, route_key) VALUES (?, ?, ?, ?)');
    link.run('bot-local', 'bot-1', 'canonical', null);
    await expect(invokeUpdate('bot-local', { status: 'archived' })).rejects.toThrow(/Bot task lifecycle/);

    h.sqlite!.prepare('UPDATE bot_session_links SET role = ?, route_key = ? WHERE session_id = ?')
      .run(role, routeKey, 'bot-local');
    const status = () => (h.sqlite!.prepare('SELECT status FROM sessions WHERE id = ?').get('bot-local') as { status: string }).status;
    await invokeUpdate('bot-local', { status: 'archived' });
    expect(status()).toBe('archived');
    if (role === 'group') h.sqlite!.exec("UPDATE bot_session_links SET archived_at=NULL WHERE session_id='bot-local'");
    await restoreArchivedSessionForSend('bot-local');
    expect(status()).toBe('active');
    if (role === 'group') expect((h.sqlite!.prepare("SELECT archived_at FROM bot_session_links WHERE session_id='bot-local'").get() as { archived_at: number }).archived_at).toBeGreaterThan(0);
    await invokeUpdate('bot-local', { status: 'deleted' });
    expect(status()).toBe('deleted');
  });

  it('persists and broadcasts title-only patches to device-link subscribers', async () => {
    await invokeUpdate('codex-local', { title: '排查远程标题同步' });

    const persisted = h
      .sqlite!.prepare('SELECT title FROM sessions WHERE id = ?')
      .get('codex-local') as { title: string };
    expect(persisted.title).toBe('排查远程标题同步');
    expect(h.tapWindowBroadcast).toHaveBeenCalledWith(
      'local-db:sessions:patched',
      expect.objectContaining({
        sessionId: 'codex-local',
        patch: expect.objectContaining({ title: '排查远程标题同步' }),
      }),
    );
  });

  it('broadcasts permission setting patches to every mounted client', async () => {
    await invokeUpdate('codex-local', { permissionMode: 'ask' });

    expect(h.tapWindowBroadcast).toHaveBeenCalledWith(
      'local-db:sessions:patched',
      expect.objectContaining({
        sessionId: 'codex-local',
        patch: { permissionMode: 'ask' },
      }),
    );
  });

  it('broadcasts status-only patches so secondary windows converge on delete', async () => {
    await invokeUpdate('cc-local', { status: 'deleted' });

    const persisted = h
      .sqlite!.prepare('SELECT status FROM sessions WHERE id = ?')
      .get('cc-local') as { status: string };
    expect(persisted.status).toBe('deleted');
    // #3175 回归:纯 status 变化(无 title / settings / project / pinnedAt)也必须广播
    // sessions:patched,否则「在新窗口打开」的副窗口收不到删除,仍停留在旧视图。
    expect(h.tapWindowBroadcast).toHaveBeenCalledWith(
      'local-db:sessions:patched',
      expect.objectContaining({
        sessionId: 'cc-local',
        patch: { status: 'deleted', archivedAt: null, snoozedUntil: null, snoozedAt: null },
      }),
    );
    expect(h.compactSessionToolResultsBestEffort).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'cc-local' }),
    );
  });

  it('advances the bounded-list clock monotonically on handoffs without changing the last human send', async () => {
    const before = h.sqlite!.prepare('SELECT user_send_at FROM sessions WHERE id = ?').get('codex-local');
    await touchSessionActivityInDb('codex-local', 1_786_500_050_000);
    await touchSessionActivityInDb('codex-local', 1_786_500_040_000);
    expect(h.sqlite!.prepare('SELECT user_send_at FROM sessions WHERE id = ?').get('codex-local')).toEqual(before);
    expect(h.sqlite!.prepare('SELECT last_activity_at, updated_at FROM sessions WHERE id = ?').get('codex-local'))
      .toEqual({ last_activity_at: 1_786_500_050_000, updated_at: 1_786_500_050_000 });
    expect(h.tapWindowBroadcast).toHaveBeenCalledWith('local-db:sessions:patched', expect.objectContaining({
      sessionId: 'codex-local', patch: {
        lastActivityAt: new Date(1_786_500_050_000).toISOString(),
        updatedAt: new Date(1_786_500_050_000).toISOString(),
      },
    }));
    await invokeUpdate('codex-local', { title: 'Renamed', status: 'archived' });
    markSessionTurnEnded('codex-local');
    await drainSessionActiveTurnWrites('codex-local');
    const releaseSuppression = beginSessionTurnEndedSuppression();
    try {
      await touchSessionActivityInDb('codex-local', 1_786_500_070_000);
    } finally {
      releaseSuppression();
    }
    expect(h.sqlite!.prepare('SELECT last_activity_at FROM sessions WHERE id = ?').get('codex-local'))
      .toEqual({ last_activity_at: 1_786_500_050_000 });
  });

  // #14183 / unit with SQLite. A cache loaded before a silent continuation
  // keeps the old warning until the real completion push advances both clocks.
  it('clears an old auto-resume warning with the silent continuation completion patch', async () => {
    const sessionId = 'codex-local';
    const cache = { userSendAt: 100, activeTurnStartedAt: 100, lastTurnEndedAt: 200 };
    const failure = { finishedAt: 250, errorMsg: 'scheduled task auto-resume failed', failureKind: 'execution' as const };
    h.sqlite!.prepare('UPDATE sessions SET active_turn_started_at = ?, last_turn_ended_at = ? WHERE id = ?')
      .run(cache.activeTurnStartedAt, cache.lastTurnEndedAt, sessionId);
    const db = createDbClientForHandle({ db: h.sqlite!, drizzle: drizzle(h.sqlite!, { schema }) });
    const terminal = { sessionInstanceId: 'instance', sessionTurnGeneration: 2 };
    const rollback = await markSessionSilentContinuationStarted(
      sessionId, terminal.sessionInstanceId, terminal.sessionTurnGeneration, () => db, () => true,
      (error) => { throw new Error(String(error)); },
    );
    expect(rollback).toBeTypeOf('function');

    const persisted = Promise.withResolvers<void>();
    markSessionTurnEndedAfterBarrier(sessionId, persisted.promise, terminal);
    expect(h.tapWindowBroadcast).not.toHaveBeenCalled();
    expect(isAutoResumeFailureSupersededBySession(failure, cache)).toBe(false);
    persisted.resolve();
    await drainSessionActiveTurnWrites(sessionId);

    expect(h.tapWindowBroadcast).toHaveBeenCalledOnce();
    const [channel, payload] = h.tapWindowBroadcast.mock.calls[0]!;
    expect(channel).toBe('local-db:sessions:patched');
    expect(payload.sessionId).toBe(sessionId);
    expect(isAutoResumeFailureSupersededBySession(failure, { ...cache, ...payload.patch })).toBe(true);
  });

  it('writes human send and activity together without rewinding a newer handoff', async () => {
    await touchSessionActivityInDb('codex-local', 1_786_500_060_000);
    await touchUserSendInDb('codex-local', 1_786_500_050_000);
    expect(h.sqlite!.prepare('SELECT user_send_at, last_activity_at FROM sessions WHERE id = ?').get('codex-local'))
      .toEqual({ user_send_at: 1_786_500_050_000, last_activity_at: 1_786_500_060_000 });
    expect(h.tapWindowBroadcast).toHaveBeenLastCalledWith('local-db:sessions:patched', expect.objectContaining({
      patch: expect.objectContaining({ lastActivityAt: new Date(1_786_500_060_000).toISOString() }),
    }));
    h.tapWindowBroadcast.mockClear();
    await touchUserSendInDb('codex-local', 1_786_500_050_000);
    expect(h.tapWindowBroadcast).not.toHaveBeenCalled();
  });

  // Unit with isolated SQLite: first send and later sends used to retain the
  // temporary cwd as a project. Reopen/move must not retain stale membership.
  it('retains only the selected project on send and clears membership on an explicit move', async () => {
    h.sqlite!.prepare("UPDATE sessions SET workspace_kind = 'project', project_dir = '/product', working_dir = '/tmp/checkout' WHERE id = ?")
      .run('codex-local');
    const real = await vi.importActual<typeof import('../recentWorkdirs')>('../recentWorkdirs');
    h.touchRecentWorkdir.mockImplementation(async (dir, atMs, platform) => real.touchRecentWorkdir(dir, atMs, platform));
    await touchUserSendInDb('codex-local', 50);
    expect(h.sqlite!.prepare('SELECT path FROM recent_workdirs').all()).toEqual([]);
    h.sqlite!.prepare('INSERT INTO recent_workdirs VALUES (?, ?)').run('/product', 1);
    await touchUserSendInDb('codex-local', 100);
    await touchUserSendInDb('codex-local', 200);
    expect(h.sqlite!.prepare('SELECT path FROM recent_workdirs').all()).toEqual([{ path: '/product' }]);
    await invokeUpdate('codex-local', { title: 'Renamed' });
    expect(h.sqlite!.prepare('SELECT project_dir FROM sessions WHERE id = ?').get('codex-local')).toEqual({ project_dir: '/product' });
    await invokeUpdate('codex-local', { workingDir: '/tmp/next-checkout' });
    expect(h.sqlite!.prepare('SELECT project_dir FROM sessions WHERE id = ?').get('codex-local')).toEqual({ project_dir: '/product' });
    await invokeUpdate('codex-local', { workingDir: '/another-project', workspaceKind: 'project' });
    expect(h.sqlite!.prepare('SELECT project_dir FROM sessions WHERE id = ?').get('codex-local')).toEqual({ project_dir: null });
  });

  // Unit regression: persistence alone left other windows/device-link mirrors
  // grouping by the old project. Exercise the real update handler and its pushes.
  it.each([
    { workingDir: '/another-project', workspaceKind: 'project' as const },
    { workspaceKind: 'dialogue' as const },
  ])('broadcasts cleared membership to mounted clients after a move: %j', async patch => {
    h.sqlite!.prepare("UPDATE sessions SET project_dir = '/product' WHERE id = ?").run('codex-local');
    const windows = [0, 1].map(() => ({
      isDestroyed: vi.fn(() => false), webContents: { send: vi.fn() },
    }));
    h.windows = windows;
    await invokeUpdate('codex-local', patch);
    const payload = expect.objectContaining({
      sessionId: 'codex-local', patch: expect.objectContaining({ ...patch, projectDir: null }),
    });
    expect(h.tapWindowBroadcast).toHaveBeenCalledWith('local-db:sessions:patched', payload);
    for (const window of windows) {
      expect(window.webContents.send).toHaveBeenCalledWith('local-db:sessions:patched', payload);
    }
  });

  it('does not advance a terminal handoff while the goal is active', async () => {
    h.sqlite!.exec("CREATE TABLE session_goals (session_id TEXT PRIMARY KEY, status TEXT); INSERT INTO session_goals VALUES ('codex-local', 'active')");
    await touchSessionActivityInDb('codex-local', 1_786_500_050_000, true);
    expect(h.sqlite!.prepare('SELECT last_activity_at FROM sessions WHERE id = ?').get('codex-local'))
      .toEqual({ last_activity_at: null });
    h.sqlite!.prepare("UPDATE session_goals SET status = 'paused'").run();
    await touchSessionActivityInDb('codex-local', 1_786_500_060_000, true);
    expect(h.sqlite!.prepare('SELECT last_activity_at FROM sessions WHERE id = ?').get('codex-local'))
      .toEqual({ last_activity_at: 1_786_500_060_000 });
  });

  it.each([
    ['generic', 'archived'],
    ['generic', 'deleted'],
    ['patch-meta', 'archived'],
    ['patch-meta', 'deleted'],
  ] as const)('preserves project activity through %s %s', async (writer, status) => {
    h.sqlite!.prepare(
      "UPDATE sessions SET workspace_kind = 'project', source = 'desktop' WHERE id = ?",
    ).run('codex-local');
    // Exercise the real upsert against this test's isolated SQLite database.
    const real = await vi.importActual<typeof import('../recentWorkdirs')>('../recentWorkdirs');
    h.touchRecentWorkdir.mockImplementation(async (dir, atMs, platform) =>
      real.touchRecentWorkdir(dir, atMs, platform),
    );
    h.sqlite!.prepare('INSERT INTO recent_workdirs VALUES (?, ?)').run('/old/dir', 1);
    const sentAt = 1_786_500_050_000;
    await touchUserSendInDb('codex-local', sentAt);
    h.touchRecentWorkdir.mockClear();

    if (writer === 'generic') await invokeUpdate('codex-local', { status });
    else await invokePatchMeta('codex-local', { status });

    expect(h.touchRecentWorkdir).not.toHaveBeenCalled();
    expect(h.sqlite!.prepare('SELECT * FROM recent_workdirs').all()).toEqual([
      { path: '/old/dir', last_used_at: sentAt },
    ]);
    // Even physically removing the last task must leave the project's timestamp intact.
    h.sqlite!.prepare('DELETE FROM sessions WHERE id = ?').run('codex-local');
    expect(h.sqlite!.prepare('SELECT * FROM recent_workdirs').all()).toEqual([
      { path: '/old/dir', last_used_at: sentAt },
    ]);
  });

  it.each(['archived', 'deleted'] as const)(
    'does not retain scheduler projects when the generic writer marks them %s',
    async (status) => {
      h.sqlite!.prepare(
        "UPDATE sessions SET workspace_kind = 'project', source = 'scheduler' WHERE id = ?",
      ).run('codex-local');

      await invokeUpdate('codex-local', { status });

      expect(h.touchRecentWorkdir).not.toHaveBeenCalled();
    },
  );

  it('does not register a worker directory when its project target changes', async () => {
    h.sqlite!.prepare("UPDATE sessions SET orca_role = 'worker' WHERE id = ?").run('codex-local');

    await invokeUpdate('codex-local', { workingDir: '/worker/dir', workspaceKind: 'project' });

    expect(h.touchRecentWorkdir).not.toHaveBeenCalled();
  });

  it('suppresses the recent-project refresh after an owner switch', async () => {
    h.sqlite!.prepare("UPDATE sessions SET workspace_kind = 'project' WHERE id = ?").run(
      'codex-local',
    );
    h.captureOwnerScope = true;
    h.windows = [{ isDestroyed: vi.fn(() => false), webContents: { send: vi.fn() } }];
    h.routeLock.mockImplementationOnce(async (_sessionId, task) => {
      const result = await task();
      h.ownerCurrent = false;
      return result;
    });

    await invokeUpdate('codex-local', { workspaceKind: 'project' });

    expect(h.touchRecentWorkdir).toHaveBeenCalledWith(
      '/old/dir',
      expect.any(Number),
      process.platform,
      h.client,
    );
    expect(h.windows[0]?.webContents.send).not.toHaveBeenCalledWith(
      'local-db:recent-workdirs:changed',
      expect.anything(),
    );
  });

  it('broadcasts local unarchive status patches to every window (#3175)', async () => {
    h.sqlite!.prepare("UPDATE sessions SET status = 'archived', archived_at = 1700000000000 WHERE id = ?").run('codex-local');

    await invokeUpdate('codex-local', { status: 'active' });
    await vi.dynamicImportSettled();

    const persisted = h
      .sqlite!.prepare('SELECT status, archived_at AS archivedAt FROM sessions WHERE id = ?')
      .get('codex-local') as { status: string; archivedAt: number | null };
    expect(persisted.status).toBe('active');
    expect(persisted.archivedAt).toBeNull();
    expect(h.tapWindowBroadcast).toHaveBeenCalledWith('local-db:sessions:patched', {
      sessionId: 'codex-local',
      patch: { status: 'active', archivedAt: null, snoozedUntil: null, snoozedAt: null },
    });
    expect(h.compactSessionToolResultsBestEffort).not.toHaveBeenCalled();
  });

  // setStatus 的归档形是 { status, pinnedAt: null }:广播沿用置顶合并逻辑,
  // 归档一并清 pin 与摘要(归档列表不该保留 pin 标记)。
  it('broadcasts local archive status patches with the unpin merge (#3175)', async () => {
    await invokeUpdate('codex-local', { status: 'archived', pinnedAt: null });
    await vi.dynamicImportSettled();

    const persisted = h
      .sqlite!.prepare('SELECT status, pinned_at AS pinnedAt, archived_at AS archivedAt FROM sessions WHERE id = ?')
      .get('codex-local') as { status: string; pinnedAt: number | null; archivedAt: number | null };
    expect(persisted.status).toBe('archived');
    expect(persisted.pinnedAt).toBeNull();
    expect(persisted.archivedAt).toBeGreaterThan(0);
    expect(h.tapWindowBroadcast).toHaveBeenCalledWith('local-db:sessions:patched', {
      sessionId: 'codex-local',
      patch: {
        status: 'archived',
        archivedAt: new Date(persisted.archivedAt!).toISOString(),
        pinnedAt: null,
        summary: null,
        snoozedUntil: null,
        snoozedAt: null,
      },
    });
    expect(h.compactSessionToolResultsBestEffort).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'codex-local' }),
    );
  });

  // 2026-12-05 user decision: inbox Done settles a task that stays open (bound automation or pin).
  // Production entries: sessions:update (this computer's Done) and patch-meta (a controller's or the
  // phone's Done). Before this change both refused the flag, so the task could never leave Pending.
  // Contract: the host stamps its own clock, mirrors receive inboxHandledAt rather than the request
  // flag, updated_at is untouched (sidebar order), and a retry of a stale timestamp writes nothing.
  it.each([invokeUpdate, invokePatchMeta])('records inbox Done with the host clock through %o', async (invoke) => {
    h.sqlite!.prepare('UPDATE sessions SET updated_at = 1, last_activity_at = 2 WHERE id = ?').run('codex-local');
    const inboxHandled = new Date(2).toISOString();
    const before = Date.now();
    await invoke('codex-local', { inboxHandled });
    const row = h.sqlite!.prepare('SELECT inbox_handled_at AS handled, updated_at AS updated FROM sessions WHERE id = ?')
      .get('codex-local') as { handled: number; updated: number };
    expect(row.handled).toBeGreaterThanOrEqual(before);
    expect(row.updated).toBe(1);
    expect(h.tapWindowBroadcast).toHaveBeenCalledWith('local-db:sessions:patched', {
      sessionId: 'codex-local',
      patch: { inboxHandledAt: new Date(row.handled).toISOString() },
    });
    h.tapWindowBroadcast.mockClear();
    h.sqlite!.prepare('UPDATE sessions SET last_activity_at = 3 WHERE id = ?').run('codex-local');
    await expect(invoke('codex-local', { inboxHandled })).rejects.toThrow('[PRECONDITION_FAILED]');
    await expect(invoke('codex-local', { title: 'Do not apply', inboxHandled: false })).rejects.toThrow('[INVALID_PARAMS]');
    expect(h.sqlite!.prepare('SELECT title, inbox_handled_at AS handled FROM sessions WHERE id = ?').get('codex-local'))
      .toEqual({ title: expect.not.stringMatching('Do not apply'), handled: row.handled });
    expect(h.tapWindowBroadcast).not.toHaveBeenCalled();
  });

  // The destructive option is command metadata. Both real IPC handlers must
  // journal it only after archiving and keep it out of the session projection.
  it.each([invokeUpdate, invokePatchMeta])('applies discard after archive in %s', async (invoke) => {
    const statuses: unknown[] = [];
    h.requestRecycle
      .mockImplementationOnce(async () => {
        statuses.push(h.sqlite!.prepare('SELECT status FROM sessions WHERE id = ?').get('codex-local'));
      })
      .mockImplementationOnce(async () => {
        statuses.push(h.sqlite!.prepare('SELECT status FROM sessions WHERE id = ?').get('codex-local'));
      });
    await invoke('codex-local', { status: 'archived', pinnedAt: null, discardWorktreeChanges: true });

    expect(statuses).toEqual([{ status: 'active' }, { status: 'archived' }]);
    expect(h.requestRecycle).toHaveBeenNthCalledWith(2, 'codex-local', expect.any(Array), true);
    await invoke('codex-local', { status: 'archived', pinnedAt: null, discardWorktreeChanges: true });
    expect(h.requestRecycle).toHaveBeenCalledTimes(2);
    expect(h.tapWindowBroadcast).toHaveBeenCalledWith('local-db:sessions:patched', {
      sessionId: 'codex-local',
      patch: {
        status: 'archived',
        archivedAt: expect.any(String),
        pinnedAt: null,
        summary: null,
        snoozedUntil: null,
        snoozedAt: null,
      },
    });
  });

  it('cleans runtime state before releasing the local terminal status lock', async () => {
    const order: string[] = [];
    h.prepareSharedTaskClosure.mockImplementationOnce(async () => {
      order.push('sharing-prepared');
      return { sessionId: 'codex-local', marker: 1, rowIds: [7] };
    });
    h.runtimeCleanup.mockImplementationOnce(() => order.push('runtime-cleanup'));
    h.closeSharedTask.mockImplementationOnce(async () => { order.push('sharing-closed'); });
    h.routeLock.mockImplementationOnce(async (_sessionId, task) => {
      const result = await task();
      order.push('lock-released');
      h.sqlite!.prepare("UPDATE sessions SET status = 'active' WHERE id = ?").run('codex-local');
      return result;
    });

    await invokeUpdate('codex-local', { status: 'archived' });

    expect(order).toEqual(['sharing-prepared', 'runtime-cleanup', 'sharing-closed', 'lock-released']);
    expect(h.runtimeCleanup).toHaveBeenCalledOnce();
    expect(h.closeSharedTask).toHaveBeenCalledWith('codex-local', h.client);
  });

  it('restores an archived task through the remote adapter and existing patch-meta handler', async () => {
    h.sqlite!.prepare("UPDATE sessions SET status = 'archived' WHERE id = ?").run('codex-local');
    const invoke = vi.fn(async (_device: string, channel: string, args: unknown[]) => {
      expect(channel).toBe('local-db:sessions:patch-meta');
      return { ok: true as const, result: await invokePatchMeta(args[0] as string, args[1] as Record<string, unknown>) };
    });
    const restore = createRemoteSessionsStatusSetter({ captureAccess: () => () => {}, invoke });
    expect(await restore({ deviceId: 'studio', sessionIds: ['codex-local'], status: 'active' })).toMatchObject({
      ok: true, changed: [{ sessionId: 'codex-local', status: 'active' }],
    });
    expect(h.sqlite!.prepare('SELECT status FROM sessions WHERE id = ?').get('codex-local')).toEqual({ status: 'active' });
    expect(invoke).toHaveBeenCalledOnce();
    expect(h.closeSharedTask).not.toHaveBeenCalled();
  });

  it('reports an unknown remote result when the receipt query overloads after the status write', async () => {
    h.sqlite!.prepare("UPDATE sessions SET status = 'archived' WHERE id = ?").run('codex-local');
    const receiptQuery = vi.spyOn(sessionQueries, 'selectSessionWithCount')
      .mockRejectedValueOnce(new Error('db worker RPC queue overloaded'));
    try {
      let handlerError: unknown;
      const invoke = vi.fn(async (_device: string, _channel: string, args: unknown[]): Promise<InvokeResultPayload> => {
        try {
          return { ok: true as const, result: await invokePatchMeta(args[0] as string, args[1] as Record<string, unknown>) };
        } catch (error) {
          handlerError = error;
          // Preserve the handler error as dispatch does: newer hosts may wrap it first.
          const message = error instanceof Error ? error.message : String(error);
          const code = message.includes('db worker RPC queue overloaded') ? 'BACKPRESSURE' : 'IPC_ERROR';
          return { ok: false as const, error: { code, message } };
        }
      });
      const restore = createRemoteSessionsStatusSetter({ captureAccess: () => () => {}, invoke });
      expect(await restore({ deviceId: 'studio', sessionIds: ['codex-local', 'unattempted'], status: 'active' })).toMatchObject({
        ok: false, errorCode: 'REMOTE_RESULT_UNKNOWN', changed: [],
        message: expect.stringContaining('请先查询目标任务状态'),
        failedSessionId: 'codex-local', remainingSessionIds: ['unattempted'],
      });
      expect(h.sqlite!.prepare('SELECT status FROM sessions WHERE id = ?').get('codex-local')).toEqual({ status: 'active' });
      expect(handlerError).toBeInstanceOf(Error);
      expect((handlerError as Error).message).toBe('[PRECONDITION_FAILED] Worktree is busy or its recovery record could not be saved');
      expect(receiptQuery).toHaveBeenCalledOnce();
      expect(invoke).toHaveBeenCalledOnce();
    } finally {
      receiptQuery.mockRestore();
    }
  });

  // #11185, DB tier: remote cleanup must preserve a task pinned after the
  // controller's probe, with no runtime/recycle side effects on rejection.
  it('rejects guarded remote cleanup before stopping or recycling a used task', async () => {
    Object.assign(h.client!, { tx: async (name: string, args: unknown) => runDbTransaction(h.sqlite!, { name, args }) });
    h.sqlite!.prepare("UPDATE sessions SET pinned_at = 1 WHERE id = 'codex-local'").run();
    const handler = h.handlers.get('local-db:sessions:discard-unused')!;
    await expect(handler({}, 'codex-local')).rejects.toThrow('PRECONDITION_FAILED');
    expect(h.sqlite!.prepare("SELECT status FROM sessions WHERE id = 'codex-local'").get())
      .toEqual({ status: 'active' });
    expect(h.requestRecycle).not.toHaveBeenCalled();
    expect(h.runtimeCleanup).not.toHaveBeenCalled();
    expect(h.closeSharedTask).not.toHaveBeenCalled();
  });

  it.each(['active', 'archived'] as const)('remote patch-meta cannot change a deleted task to %s', async (status) => {
    h.sqlite!.prepare("UPDATE sessions SET status = 'deleted' WHERE id = ?").run('codex-local');
    await expect(invokePatchMeta('codex-local', { status })).rejects.toThrow('已删除的任务不能恢复或归档');
    expect(h.sqlite!.prepare('SELECT status FROM sessions WHERE id = ?').get('codex-local')).toEqual({ status: 'deleted' });
  });

  it('cleans runtime state before releasing the remote terminal status lock', async () => {
    const order: string[] = [];
    h.prepareSharedTaskClosure.mockImplementationOnce(async () => {
      order.push('sharing-prepared');
      return { sessionId: 'codex-local', marker: 1, rowIds: [7] };
    });
    h.runtimeCleanup.mockImplementationOnce(() => order.push('runtime-cleanup'));
    h.closeSharedTask.mockImplementationOnce(async () => { order.push('sharing-closed'); });
    h.routeLock.mockImplementationOnce(async (_sessionId, task) => {
      const result = await task();
      order.push('lock-released');
      h.sqlite!.prepare("UPDATE sessions SET status = 'active' WHERE id = ?").run('codex-local');
      return result;
    });

    await patchSessionMetaInDb('codex-local', { status: 'archived' });

    expect(order).toEqual(['sharing-prepared', 'runtime-cleanup', 'sharing-closed', 'lock-released']);
    expect(h.runtimeCleanup).toHaveBeenCalledOnce();
    expect(h.closeSharedTask).toHaveBeenCalledWith('codex-local', h.client);
  });

  // Real status writer + SQLite: completion guards run inside resource locks and
  // again after recycle preparation, before any lifecycle write (integration).
  it('rejects a superseded completed card after worktree preparation without archiving it', async () => {
    let current = true;
    h.requestRecycle.mockImplementationOnce(async () => { current = false; });
    await expect(patchSessionMetaInDb('codex-local', { status: 'archived' }, {
      beforeWrite: () => { if (!current) throw new Error('card changed'); },
    })).rejects.toThrow('[PRECONDITION_FAILED]');
    expect(h.sqlite!.prepare('SELECT status FROM sessions WHERE id = ?').get('codex-local')).toEqual({ status: 'active' });
    expect(h.runtimeCleanup).not.toHaveBeenCalled();
    expect(h.prepareSharedTaskClosure).not.toHaveBeenCalled();
  });

  it('does not commit a terminal status when the shared-task journal cannot be prepared', async () => {
    h.prepareSharedTaskClosure.mockRejectedValueOnce(new Error('disk failed'));

    await expect(invokeUpdate('codex-local', { status: 'archived' })).rejects.toThrow(
      'Worktree is busy or its recovery record could not be saved',
    );
    expect(h.sqlite!.prepare('SELECT status FROM sessions WHERE id = ?').get('codex-local')).toEqual({ status: 'active' });
    expect(h.closeSharedTask).not.toHaveBeenCalled();
    expect(h.rollbackSharedTaskClosure).not.toHaveBeenCalled();
  });

  it('rolls back a prepared shared-task journal when the terminal status write fails', async () => {
    h.prepareSharedTaskClosure.mockImplementationOnce(async () => {
      h.sqlite!.prepare("UPDATE sessions SET status = 'deleted' WHERE id = ?").run('codex-local');
      return { sessionId: 'codex-local', marker: 1, rowIds: [7] };
    });

    await expect(invokeUpdate('codex-local', { status: 'archived' })).rejects.toThrow('已删除的任务不能恢复或归档');
    expect(h.rollbackSharedTaskClosure).toHaveBeenCalledWith(h.client, {
      sessionId: 'codex-local', marker: 1, rowIds: [7],
    });
    expect(h.closeSharedTask).not.toHaveBeenCalled();
  });

  it.each([true, false])('closes shared tasks when Bot deletion transitions sessions to terminal status (keep=%s)', async (keepTaskHistory) => {
    h.commitBotProfileDeletion.mockResolvedValue({
      status: keepTaskHistory ? 'archived' : 'deleted',
      sessionIds: ['bot-local', 'bot-local'],
      sessionStates: [{ id: 'bot-local', status: keepTaskHistory ? 'archived' : 'deleted', source: 'desktop' }],
    });

    await deleteBotProfileAndDetachSessionsInDb('bot-1', ['bot-local'], keepTaskHistory);
    await vi.dynamicImportSettled();

    expect(h.closeSharedTask).toHaveBeenCalledExactlyOnceWith('bot-local', h.client);
  });

  // 竞态收敛(review on #3225):写入与查询不在同一串行区间,归档写入后、查询前
  // 另一窗口可能已把行推进到 deleted。广播必须携带持久化后的 updated.status,
  // 否则副窗/控制端镜像会被请求值回滚成旧 UI 状态(已删除任务复活)。
  // routeLock 是测试注入的实现:在锁内写库完成后、handler 继续查询前,模拟
  // 另一窗口的删除落库。
  it('broadcasts the persisted status when a concurrent window deletes between write and read', async () => {
    h.routeLock.mockImplementation(async (_sessionId, task) => {
      await task();
      h.sqlite!.prepare("UPDATE sessions SET status = 'deleted' WHERE id = ?").run('codex-local');
    });

    await invokeUpdate('codex-local', { status: 'archived' });
    await vi.dynamicImportSettled();

    expect(h.tapWindowBroadcast).toHaveBeenCalledWith('local-db:sessions:patched', {
      sessionId: 'codex-local',
      patch: { status: 'deleted', archivedAt: null, snoozedUntil: null, snoozedAt: null },
    });
    // 不再出现携带请求值的回滚广播
    const statusPatches = h.tapWindowBroadcast.mock.calls
      .filter(([channel]) => channel === 'local-db:sessions:patched')
      .map(([, payload]) => (payload as { patch: { status?: string } }).patch.status);
    expect(statusPatches).toEqual(['deleted']);
  });

  // 竞态收敛(review on #3225 第二轮):读行与广播之间还有 await(摘要清理 /
  // recent-workdir / 转录迁移),期间另一窗口可删除并先广播 deleted;本 handler
  // 恢复后若用旧快照广播 archived,该广播是最后一条,镜像不会自愈——已删任务
  // 持久复活。touchRecentWorkdir 是已 mock 的依赖:在其 await 期间模拟删除落库,
  // 断言广播前重读了状态。
  it('re-reads status before broadcasting when an await intervenes after the row read', async () => {
    h.touchRecentWorkdir.mockImplementationOnce(async () => {
      h.sqlite!.prepare("UPDATE sessions SET status = 'deleted' WHERE id = ?").run('cc-local');
      return true;
    });

    await invokeUpdate('cc-local', { status: 'archived', workspaceKind: 'project' });
    await vi.dynamicImportSettled();

    expect(h.tapWindowBroadcast).toHaveBeenCalledWith('local-db:sessions:patched', {
      sessionId: 'cc-local',
      patch: expect.objectContaining({ status: 'deleted' }),
    });
    const statusPatches = h.tapWindowBroadcast.mock.calls
      .filter(([channel]) => channel === 'local-db:sessions:patched')
      .map(([, payload]) => (payload as { patch: { status?: string } }).patch.status);
    expect(statusPatches).toEqual(['deleted']);
  });

  // #12464, DB tier: IM owns this task's route lock while calling the helper.
  // Retry the same pin with a later clock and clear the stored card via patch-meta.
  it('pins the current IM task without reentering its lease or moving an existing pin', async () => {
    const first = '2026-08-03T04:08:26.000Z';
    h.routeLock.mockImplementation(async () => { throw new Error('reentered IM route lock'); });
    await invokePatchMeta('codex-local', { pinnedAt: first });
    await vi.dynamicImportSettled();
    h.tapWindowBroadcast.mockClear();
    h.summarizeSession.mockClear();
    await expect(invokePatchMeta('codex-local', { pinnedAt: '2026-08-04T00:00:00.000Z' }))
      .resolves.toMatchObject({ pinnedAt: first });
    await vi.dynamicImportSettled();
    expect(h.tapWindowBroadcast).not.toHaveBeenCalled();
    expect(h.summarizeSession).not.toHaveBeenCalled();
    h.sqlite!.prepare('UPDATE sessions SET summary = ? WHERE id = ?').run('card', 'codex-local');
    await expect(invokePatchMeta('codex-local', { pinnedAt: null })).resolves.toMatchObject({ pinnedAt: null, summary: null });
    expect(h.tapWindowBroadcast).toHaveBeenCalledWith('local-db:sessions:patched', {
      sessionId: 'codex-local', patch: { pinnedAt: null, summary: null },
    });
  });

  it('broadcasts pin and unpin patches to device-link subscribers', async () => {
    const pinnedAt = '2026-08-03T04:08:26.000Z';
    await invokeUpdate('codex-local', { pinnedAt });
    await vi.dynamicImportSettled();

    const pinned = h
      .sqlite!.prepare('SELECT pinned_at AS pinnedAt FROM sessions WHERE id = ?')
      .get('codex-local') as { pinnedAt: number | null };
    expect(pinned.pinnedAt).toBe(Date.parse(pinnedAt));
    expect(h.tapWindowBroadcast).toHaveBeenCalledWith('local-db:sessions:patched', {
      sessionId: 'codex-local',
      patch: { pinnedAt, status: 'active' },
    });
    expect(h.summarizeSession).toHaveBeenCalledWith('codex-local', { force: true });

    h.tapWindowBroadcast.mockClear();
    h.summarizeSession.mockClear();
    h.sqlite!.prepare('UPDATE sessions SET summary = ? WHERE id = ?').run(
      'PR 已提交并开启，相关单测通过。',
      'codex-local',
    );
    await invokeUpdate('codex-local', { pinnedAt: null });

    const unpinned = h
      .sqlite!.prepare('SELECT pinned_at AS pinnedAt, summary FROM sessions WHERE id = ?')
      .get('codex-local') as { pinnedAt: number | null; summary: string | null };
    expect(unpinned.pinnedAt).toBeNull();
    expect(unpinned.summary).toBeNull();
    expect(h.tapWindowBroadcast).toHaveBeenCalledWith('local-db:sessions:patched', {
      sessionId: 'codex-local',
      patch: { pinnedAt: null, summary: null },
    });
    expect(h.summarizeSession).not.toHaveBeenCalled();
  });

  it('broadcasts the stored value and skips summary generation for an invalid pin date', async () => {
    await invokeUpdate('codex-local', { pinnedAt: 'not-a-date' });
    await vi.dynamicImportSettled();

    const persisted = h
      .sqlite!.prepare('SELECT pinned_at AS pinnedAt FROM sessions WHERE id = ?')
      .get('codex-local') as { pinnedAt: number | null };
    expect(persisted.pinnedAt).toBeNull();
    expect(h.tapWindowBroadcast).toHaveBeenCalledWith('local-db:sessions:patched', {
      sessionId: 'codex-local',
      patch: { pinnedAt: null, summary: null },
    });
    expect(h.summarizeSession).not.toHaveBeenCalled();
  });

  it('relocates transcripts when workingDir actually changes on a local cc session', async () => {
    await invokeUpdate('cc-local', { workingDir: '/new/dir', workspaceKind: 'project' });

    expect(h.relocate).toHaveBeenCalledTimes(1);
    expect(h.relocate).toHaveBeenCalledWith('cc-local', '/old/dir', '/new/dir');
  });

  it.each([{ workingDir: '/new/dir', workspaceKind: 'project' }, { workspaceKind: 'dialogue' }])(
    'runs MCP move checks inside the route lock before persisting %j',
    async (patch) => {
      let locked = false;
      h.routeLock.mockImplementation(async (_id, task) => {
        locked = true;
        try {
          return await task();
        } finally {
          locked = false;
        }
      });
      const beforeUpdate = vi.fn(async () => {
        expect(locked).toBe(true);
        throw Object.assign(new Error('[PRECONDITION_FAILED] move blocked'), {
          code: 'PRECONDITION_FAILED',
        });
      });
      await expect(
        updateSessionInDb('cc-local', patch, undefined, {
          assertCurrent: () => undefined,
          beforeUpdate,
        }),
      ).rejects.toThrow('move blocked');
      expect(beforeUpdate).toHaveBeenCalledOnce();
      expect(
        h.sqlite!.prepare('SELECT working_dir FROM sessions WHERE id = ?').get('cc-local'),
      ).toEqual({ working_dir: '/old/dir' });
      expect(h.relocate).not.toHaveBeenCalled();
      expect(h.tapWindowBroadcast).not.toHaveBeenCalled();
    },
  );

  it('checks the move account fence again after closing an idle runtime and before writing', async () => {
    let current = true;
    h.closeIdleSessionForMove.mockImplementationOnce(async () => {
      current = false;
      return true;
    });
    await expect(
      updateSessionInDb('codex-local', { workingDir: '/new/dir' }, undefined, {
        beforeUpdate: async () => undefined,
        assertCurrent: () => {
          if (!current)
            throw Object.assign(new Error('[PRECONDITION_FAILED] account changed'), {
              code: 'PRECONDITION_FAILED',
            });
        },
      }),
    ).rejects.toThrow('account changed');
    expect(
      h.sqlite!.prepare('SELECT working_dir FROM sessions WHERE id = ?').get('codex-local'),
    ).toEqual({ working_dir: '/old/dir' });
    expect(h.tapWindowBroadcast).not.toHaveBeenCalled();
  });

  // #14452 P1, unit with SQLite: a busy writer can delay a bulk rename or
  // move past revocation. Earlier checks cover only pre-enqueue revocation.
  // One task per write must retain its title and project and emit no patch.
  it.each(['rename', 'move'] as const)('blocks a queued plugin %s before dispatch', async (kind) => {
    const sqlite = h.sqlite!;
    const queued = Promise.withResolvers<void>();
    const dispatch = Promise.withResolvers<void>();
    let enabled = true;
    let didQueue = false;
    const assertCurrent = () => { if (!enabled) throw new Error('Plugin disabled'); };
    const gate = async (preSend?: () => void) => {
      didQueue = true;
      queued.resolve();
      await dispatch.promise;
      preSend?.();
    };
    const proxy = (preSend?: () => void) => createDrizzleProxy({
      send: async <R>(op: string, args?: unknown) => {
        const { sql, params } = args as { sql: string; params: unknown[] };
        const stmt = sqlite.prepare(sql);
        if (op === 'rawAll') return stmt.raw().all(...params) as R;
        if (op !== 'run') throw new Error(`Unexpected operation: ${op}`);
        await gate(preSend);
        return stmt.run(...params) as R;
      },
    });
    const client = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite, { schema }) });
    const tx = client.tx;
    client.drizzleWithPreSend = proxy;
    client.tx = (async (...[name, args, transfer, preSend]: Parameters<DbClient['tx']>) => {
      await gate(preSend);
      return tx(name, args, transfer);
    }) as DbClient['tx'];
    h.client = { ...client, drizzle: proxy() };
    const taskState = () => sqlite.prepare('SELECT title, working_dir FROM sessions WHERE id = ?').get('codex-local');
    const original = taskState();
    const pending = kind === 'rename'
      ? renameSessionTitlesInDb([{ sessionId: 'codex-local', title: 'New title' }], false, async () => assertCurrent(), assertCurrent)
      : updateSessionInDb('codex-local', { workingDir: '/new/dir' }, undefined, {
          assertCurrent, beforeUpdate: async () => {}, preSend: assertCurrent,
        });
    const result = pending.catch((error: Error) => error);
    await Promise.race([queued.promise, result]);
    enabled = false;
    dispatch.resolve();

    expect(didQueue).toBe(true);
    expect(await result).toBeInstanceOf(Error);
    expect(taskState()).toEqual(original);
    expect(h.tapWindowBroadcast).not.toHaveBeenCalled();
  });

  // #6399, unit: a mutable authorization check must precede runtime close, not
  // just the final DB write; previous coverage only revoked after that close.
  it.each(['codex-local', 'pi-local'])('does not close %s when the pre-mutation check rejects', async (id) => {
    await expect(updateSessionInDb(id, { workingDir: '/new/dir' }, undefined, {
      assertCurrent: () => undefined,
      beforeUpdate: async () => undefined,
      beforeWrite: async () => { throw new Error('TASK_ACTION_AUTHORIZATION_EXPIRED'); },
    })).rejects.toThrow('PRECONDITION_FAILED');
    expect(h.closeIdleSessionForMove).not.toHaveBeenCalled();
    expect(h.sqlite!.prepare('SELECT working_dir FROM sessions WHERE id = ?').get(id))
      .toEqual({ working_dir: '/old/dir' });
  });

  it('retains transcript relocation and returned resume identity for a guarded MCP move', async () => {
    const updated = await updateSessionInDb(
      'cc-local',
      { workingDir: '/new/dir', workspaceKind: 'project' },
      undefined,
      {
        beforeUpdate: async () => undefined,
        assertCurrent: () => undefined,
      },
    );
    expect(updated.workingDir).toBe('/new/dir');
    expect(h.relocate).toHaveBeenCalledWith('cc-local', '/old/dir', '/new/dir', {
      client: h.client,
      assertCurrent: expect.any(Function),
    });
    expect(h.tapWindowBroadcast).toHaveBeenCalledWith(
      'local-db:sessions:patched',
      expect.objectContaining({ sessionId: 'cc-local' }),
    );
  });

  it.each(['cc-local', 'codex-local', 'pi-local'])(
    'awaits the final mutable move check after preparing %s',
    async (id) => {
      let prepared = false;
      h.relocate.mockImplementation(async () => {
        prepared = true;
        return { persistedSdkSessionId: null };
      });
      h.closeIdleSessionForMove.mockImplementation(async () => {
        prepared = true;
        return true;
      });
      await expect(
        updateSessionInDb(id, { workingDir: '/new/dir' }, undefined, {
          beforeUpdate: async () => undefined,
          assertCurrent: () => undefined,
          beforeWrite: async () => {
            await Promise.resolve();
            if (prepared)
              throw Object.assign(new Error('[PRECONDITION_FAILED] new worker running'), {
                code: 'PRECONDITION_FAILED',
              });
          },
        }),
      ).rejects.toThrow('new worker running');
      expect(prepared).toBe(true);
      expect(h.sqlite!.prepare('SELECT working_dir FROM sessions WHERE id = ?').get(id)).toEqual({
        working_dir: '/old/dir',
      });
      expect(h.tapWindowBroadcast).not.toHaveBeenCalled();
    },
  );

  it.each(['during relocation', 'after commit'])(
    'keeps cwd and transcripts aligned when the account switches %s',
    async (phase) => {
      let current = true;
      const readCwd = () =>
        (
          h.sqlite!.prepare('SELECT working_dir FROM sessions WHERE id = ?').get('cc-local') as {
            working_dir: string;
          }
        ).working_dir;
      h.relocate.mockImplementationOnce(async () => {
        expect(readCwd()).toBe('/old/dir');
        if (phase === 'during relocation') current = false;
        return { persistedSdkSessionId: null };
      });
      await expect(
        updateSessionInDb(
          'cc-local',
          { workingDir: '/new/dir', workspaceKind: 'project' },
          undefined,
          {
            beforeUpdate: async () => undefined,
            assertCurrent: () => {
              if (phase === 'after commit' && readCwd() === '/new/dir') current = false;
              if (!current)
                throw Object.assign(new Error('[PRECONDITION_FAILED] account changed'), {
                  code: 'PRECONDITION_FAILED',
                });
            },
          },
        ),
      ).rejects.toThrow('account changed');
      expect(h.relocate).toHaveBeenCalledOnce();
      expect(readCwd()).toBe(phase === 'after commit' ? '/new/dir' : '/old/dir');
      expect(h.touchRecentWorkdir).not.toHaveBeenCalled();
      expect(h.tapWindowBroadcast).not.toHaveBeenCalled();
    },
  );

  it('keeps the original cwd if persistence fails after transcript copying', async () => {
    h.sqlite!.exec(
      "CREATE TRIGGER reject_move BEFORE UPDATE OF working_dir ON sessions BEGIN SELECT RAISE(ABORT, 'move write failed'); END",
    );
    await expect(invokeUpdate('cc-local', { workingDir: '/new/dir' })).rejects.toThrow(
      'Worktree is busy or its recovery record could not be saved',
    );
    expect(h.relocate).toHaveBeenCalledOnce();
    expect(
      h.sqlite!.prepare('SELECT working_dir FROM sessions WHERE id = ?').get('cc-local'),
    ).toEqual({ working_dir: '/old/dir' });
    expect(h.tapWindowBroadcast).not.toHaveBeenCalled();
  });

  it('returns and broadcasts the sdkSessionId persisted during relocation', async () => {
    const liveId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    // 模拟真实编排:迁移把内存 id 持久化进 DB 并上报;handler 必须在迁移后才查
    // 返回行,并把该 id 并入广播 patch,renderer 才不会留着旧 resume id。
    h.relocate.mockImplementation(async () => {
      h.sqlite!.prepare('UPDATE sessions SET sdk_session_id = ? WHERE id = ?').run(
        liveId,
        'cc-local',
      );
      return { persistedSdkSessionId: liveId };
    });

    const updated = (await invokeUpdate('cc-local', {
      workingDir: '/new/dir',
      workspaceKind: 'project',
    })) as { sdkSessionId: string | null };

    expect(updated.sdkSessionId).toBe(liveId);
    expect(h.tapWindowBroadcast).toHaveBeenCalledWith(
      'local-db:sessions:patched',
      expect.objectContaining({
        sessionId: 'cc-local',
        patch: expect.objectContaining({ sdkSessionId: liveId }),
      }),
    );
  });

  it('does nothing when the patched workingDir equals the current one', async () => {
    await invokeUpdate('cc-local', { workingDir: '/old/dir' });
    expect(h.relocate).not.toHaveBeenCalled();
  });

  it('does nothing when a legacy Windows spelling normalizes to the patched workingDir', async () => {
    h.sqlite!.prepare('UPDATE sessions SET working_dir = ? WHERE id = ?').run(
      'D:\\repo\\project',
      'cc-local',
    );

    await invokeUpdate('cc-local', { workingDir: 'D:/repo/project' });

    expect(h.relocate).not.toHaveBeenCalled();
  });

  it('does nothing when the patch has no workingDir (move back to dialogue)', async () => {
    await invokeUpdate('cc-local', { workspaceKind: 'dialogue' });
    expect(h.relocate).not.toHaveBeenCalled();
  });

  // L338, unit: use the bootstrap port through the real move. A cold runtime has no
  // live agentKind, but only Claude defers closing until transcript relocation.
  it.each(['cc', 'pi', 'codex'])('uses the stored %s engine for cold and idle task moves', async kind => {
    const id = kind + '-local';
    for (const live of [false, true]) {
      const maker = { isSessionAlive: () => live, closeSession: h.closeSession,
        getSession: () => live ? { agentKind: kind === 'cc' ? 'claude-code' : kind, isTurnRunning: () => false } : null };
      h.getMakerIfReady.mockReturnValue(maker);
      h.closeSession.mockClear();
      const dir = '/new/' + (live ? 'idle' : 'cold');
      const row = await updateSessionInDb(id, { workingDir: dir }, { closeIdleSessionForMove: closeIdleDesktopSessionForMove });
      expect(row.workingDir).toBe(dir);
      expect(h.closeSession).toHaveBeenCalledTimes(kind === 'cc' ? 0 : 1);
    }
    const running = { isSessionAlive: () => true, closeSession: h.closeSession, getSession: () => ({ isTurnRunning: () => true }) };
    h.getMakerIfReady.mockReturnValue(running);
    h.closeSession.mockClear();
    await expect(updateSessionInDb(id, { workingDir: '/new/busy' }, { closeIdleSessionForMove: closeIdleDesktopSessionForMove }))
      .rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(h.closeSession).not.toHaveBeenCalled();
  });

  it('does nothing for codex sessions', async () => {
    await invokeUpdate('codex-local', { workingDir: '/new/dir' });
    expect(h.relocate).not.toHaveBeenCalled();
    expect(h.closeSession).toHaveBeenCalledWith('codex-local');
  });

  it.each(['codex-local', 'pi-local'])(
    'uses registered move dependencies when updating %s directly without opts',
    async (sessionId) => {
      const workingDir = path.join(os.tmpdir(), 'moved-session');
      const storedWorkingDir = normalizeWorkingDirForStorage(workingDir);

      const updated = await updateSessionInDb(sessionId, { workingDir });

      expect(h.closeIdleSessionForMove).toHaveBeenCalledExactlyOnceWith(sessionId, sessionId.split('-')[0]);
      expect(updated.workingDir).toBe(storedWorkingDir);
      expect(
        h.sqlite!.prepare('SELECT working_dir FROM sessions WHERE id = ?').get(sessionId),
      ).toEqual({ working_dir: storedWorkingDir });
    },
  );

  it('honors the registered busy-runtime result when updating directly without opts', async () => {
    h.closeIdleSessionForMove.mockResolvedValueOnce(false);

    await expect(
      updateSessionInDb('codex-local', { workingDir: path.join(os.tmpdir(), 'moved-session') }),
    ).rejects.toThrow('[PRECONDITION_FAILED]');

    expect(h.closeIdleSessionForMove).toHaveBeenCalledExactlyOnceWith('codex-local', 'codex');
    expect(
      h.sqlite!.prepare('SELECT working_dir FROM sessions WHERE id = ?').get('codex-local'),
    ).toEqual({ working_dir: '/old/dir' });
  });

  it('closes a local Pi runtime before moving its working directory', async () => {
    h.sqlite!.prepare('UPDATE sessions SET agent_kind = ? WHERE id = ?').run('pi', 'codex-local');

    await invokeUpdate('codex-local', { workingDir: '/new/dir' });

    expect(h.closeSession).toHaveBeenCalledWith('codex-local');
    expect(h.withRehydrateCloseSuppressed).toHaveBeenCalledWith(
      'codex-local',
      expect.any(Function),
    );
  });

  it.each(['cc-local', 'pi-local', 'codex-local'])('rejects moving a running %s task', async sessionId => {
    h.closeIdleSessionForMove.mockResolvedValueOnce(false);

    await expect(invokeUpdate(sessionId, { workingDir: '/new/dir' })).rejects.toThrow(
      '[PRECONDITION_FAILED]',
    );

    expect(
      h.sqlite!.prepare('SELECT working_dir FROM sessions WHERE id = ?').get(sessionId),
    ).toEqual({ working_dir: '/old/dir' });
    expect(h.relocate).not.toHaveBeenCalled();
    expect(h.closeSession).not.toHaveBeenCalled();
  });

  it('does not reacquire the route lock for a combined workingDir and status patch', async () => {
    await invokeUpdate('codex-local', { workingDir: '/new/dir', status: 'active' });

    expect(h.routeLock).toHaveBeenCalledTimes(1);
  });

  it('does nothing for remote sessions', async () => {
    await invokeUpdate('cc-remote', { workingDir: '/new/dir' });
    expect(h.relocate).not.toHaveBeenCalled();
    expect(h.closeSession).not.toHaveBeenCalled();
  });

  it('refuses to move a task whose working directory is a managed worktree', async () => {
    const worktreeDir = path.join(h.userDataDir!, '.cindy-worktrees', 'steady-goodall');
    h.sqlite!.prepare('UPDATE sessions SET working_dir = ? WHERE id = ?').run(worktreeDir, 'cc-local');

    await expect(invokeUpdate('cc-local', { workingDir: '/new/dir' }))
      .rejects.toThrow(/cannot be moved outside its worktree/i);

    // 拒绝发生在任何写库/关 runtime 之前:归属分裂的“半移动”不会落盘。
    expect(h.sqlite!.prepare('SELECT working_dir FROM sessions WHERE id = ?').get('cc-local'))
      .toEqual({ working_dir: worktreeDir });
    expect(h.closeSession).not.toHaveBeenCalled();
    expect(h.relocate).not.toHaveBeenCalled();
  });

  it('persists a project move without relocating a bound worktree or its transcript', async () => {
    const worktree = path.join(h.userDataDir!, '.cindy-worktrees', 'task');
    h.sqlite!.prepare('UPDATE sessions SET working_dir = ? WHERE id = ?').run(worktree, 'cc-local');
    await invokeUpdate('cc-local', { workspaceKind: 'project', workingDir: '/new/project' });
    expect(h.sqlite!.prepare('SELECT working_dir, project_dir FROM sessions WHERE id = ?').get('cc-local'))
      .toEqual({ working_dir: worktree, project_dir: '/new/project' });
    expect(h.closeSession).not.toHaveBeenCalled();
    expect(h.relocate).not.toHaveBeenCalled();
  });

  it('still allows moving a worktree session back to a dialogue', async () => {
    const worktreeDir = path.join(h.userDataDir!, '.cindy-worktrees', 'steady-goodall');
    h.sqlite!.prepare('UPDATE sessions SET working_dir = ? WHERE id = ?').run(worktreeDir, 'cc-local');

    // 「移到对话」的 patch 不带 workingDir:归属根本不参与判定,只改 workspaceKind,
    // 目录仍停在 worktree 里(与 renderer 预检、与 Main 的 beforeMove 门控同口径)。
    await invokeUpdate('cc-local', { workspaceKind: 'dialogue' });

    expect(
      h.sqlite!.prepare('SELECT working_dir, workspace_kind FROM sessions WHERE id = ?').get('cc-local'),
    ).toEqual({ working_dir: worktreeDir, workspace_kind: 'dialogue' });
  });

  it('allows moving between subdirectories of the same managed worktree', async () => {
    const worktreeDir = path.join(h.userDataDir!, '.cindy-worktrees', 'steady-goodall');
    const from = path.join(worktreeDir, 'src');
    const to = path.join(worktreeDir, 'tests');
    h.sqlite!.prepare('UPDATE sessions SET working_dir = ? WHERE id = ?').run(from, 'cc-local');

    // 归属根相同（都是 steady-goodall）:不是跨 worktree 移动,与注释里的「子目录归到根」一致。
    await invokeUpdate('cc-local', { workingDir: to });

    expect(h.sqlite!.prepare('SELECT working_dir FROM sessions WHERE id = ?').get('cc-local'))
      .toEqual({ working_dir: to.replace(/\\/g, '/') });
  });

  it('refuses clearing the working directory of a worktree session', async () => {
    const worktreeDir = path.join(h.userDataDir!, '.cindy-worktrees', 'steady-goodall');
    h.sqlite!.prepare('UPDATE sessions SET working_dir = ? WHERE id = ?').run(worktreeDir, 'cc-local');

    // 显式清空同样是改归属:不能因为「不是字符串」就放过。
    await expect(invokeUpdate('cc-local', { workingDir: null }))
      .rejects.toThrow(/cannot be moved outside its worktree/i);
    await expect(invokeUpdate('cc-local', { workingDir: '  ' }))
      .rejects.toThrow(/cannot be moved outside its worktree/i);
    expect(h.sqlite!.prepare('SELECT working_dir FROM sessions WHERE id = ?').get('cc-local'))
      .toEqual({ working_dir: worktreeDir });

    // 普通会话不受影响;未传该键的 update(如移到对话)也照旧。
    await invokeUpdate('codex-local', { workingDir: null });
    expect(h.sqlite!.prepare('SELECT working_dir FROM sessions WHERE id = ?').get('codex-local'))
      .toEqual({ working_dir: null });
  });

  it('refuses further moves for a session still bound to a worktree after an earlier half-move', async () => {
    const worktreeDir = path.join(h.userDataDir!, '.cindy-worktrees', 'steady-goodall');
    // 旧版允许过的半移动存量行:cwd 已经落在普通项目,worktree 绑定还在旧 worktree。
    // 只看 cwd 会漏掉这类行,归属必须问 worktreeStore(组合层注入)。
    h.sqlite!.prepare('UPDATE sessions SET working_dir = ?, worktree_path = ? WHERE id = ?')
      .run('/other/project', worktreeDir, 'cc-local');
    setSessionWorktreeBindingLookup((sessionId) => (sessionId === 'cc-local' ? worktreeDir : null));

    await expect(invokeUpdate('cc-local', { workingDir: '/another/project' }))
      .rejects.toThrow(/cannot be moved outside its worktree/i);
    expect(h.sqlite!.prepare('SELECT working_dir FROM sessions WHERE id = ?').get('cc-local'))
      .toEqual({ working_dir: '/other/project' });

    // 移回它自己的 worktree 是修复而不是跨根,应当放行。
    await invokeUpdate('cc-local', { workingDir: worktreeDir });
    expect(h.sqlite!.prepare('SELECT working_dir FROM sessions WHERE id = ?').get('cc-local'))
      .toEqual({ working_dir: worktreeDir.replace(/\\/g, '/') });
  });

  it('allows moving a session whose worktree was already recycled', async () => {
    const worktreeDir = path.join(h.userDataDir!, '.cindy-worktrees', 'recycled-name');
    // 回收后 store 里没有绑定(注入查询返回 null),但 cwd 与快照仍留着历史 worktree 路径:
    // 归属以 store 为准,这类会话不能被永久拦死。
    h.sqlite!.prepare('UPDATE sessions SET working_dir = ?, worktree_path = ? WHERE id = ?')
      .run(worktreeDir, worktreeDir, 'cc-local');
    setSessionWorktreeBindingLookup(() => null);

    await invokeUpdate('cc-local', { workingDir: '/another/project' });

    expect(h.sqlite!.prepare('SELECT working_dir FROM sessions WHERE id = ?').get('cc-local'))
      .toEqual({ working_dir: '/another/project' });
  });

  it('does not treat a recycled worktree snapshot as a live binding', async () => {
    const worktreeDir = path.join(h.userDataDir!, '.cindy-worktrees', 'recycled-name');
    // 回收后 worktreeStore 删条目但保留 DB 快照(徽标以 store 为准):这类行不应被拦住。
    h.sqlite!.prepare('UPDATE sessions SET working_dir = ?, worktree_path = ? WHERE id = ?')
      .run('/other/project', worktreeDir, 'cc-local');
    setSessionWorktreeBindingLookup(() => null);

    await invokeUpdate('cc-local', { workingDir: '/another/project' });

    expect(h.sqlite!.prepare('SELECT working_dir FROM sessions WHERE id = ?').get('cc-local'))
      .toEqual({ working_dir: '/another/project' });
  });

  it('refuses the same move through the shared entry point used by the MCP tools', async () => {
    const worktreeDir = path.join(h.userDataDir!, '.cindy-worktrees', 'steady-goodall');
    h.sqlite!.prepare('UPDATE sessions SET working_dir = ? WHERE id = ?').run(worktreeDir, 'codex-local');

    // MCP 的 move_sessions 等非 IPC 调用方直接走 updateSessionInDb:守卫必须同样生效,
    // 且让调用方看到「需要 handoff」而不是笼统的移动失败。
    const rejected = await updateSessionInDb('codex-local', { workingDir: '/new/dir' })
      .then(() => null, (err: unknown) => err);
    expect(rejected).toBeInstanceOf(Error);
    expect(rejected).toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect((rejected as Error).message).toMatch(/worktree handoff is required/i);
    // renderer 按共享契约识别这次拒绝(同一常量,两侧不手写漂移)。
    expect(isWorktreeMoveBlockedError(rejected)).toBe(true);

    expect(h.closeIdleSessionForMove).not.toHaveBeenCalled();
    expect(h.sqlite!.prepare('SELECT working_dir FROM sessions WHERE id = ?').get('codex-local'))
      .toEqual({ working_dir: worktreeDir });
  });

  it('allows binding a task to the worktree created for it', async () => {
    const worktreeDir = path.join(h.userDataDir!, '.cindy-worktrees', 'steady-goodall');

    await invokeUpdate('cc-local', { workingDir: worktreeDir });

    expect(h.sqlite!.prepare('SELECT working_dir FROM sessions WHERE id = ?').get('cc-local'))
      .toEqual({ working_dir: worktreeDir.replace(/\\/g, '/') });
  });

  it('allows a no-op move that stays inside the same worktree root', async () => {
    const worktreeDir = path.join(h.userDataDir!, '.cindy-worktrees', 'steady-goodall');
    h.sqlite!.prepare('UPDATE sessions SET working_dir = ? WHERE id = ?').run(worktreeDir, 'cc-local');

    await invokeUpdate('cc-local', { workingDir: worktreeDir.replace(/\\/g, '/') });

    expect(h.sqlite!.prepare('SELECT working_dir FROM sessions WHERE id = ?').get('cc-local'))
      .toEqual({ working_dir: worktreeDir.replace(/\\/g, '/') });
  });
});

async function invokeSetPinnedCardSummaries(event: unknown, enabled: unknown): Promise<unknown> {
  const handler = h.handlers.get('local-db:sessions:set-pinned-card-summaries');
  if (!handler) throw new Error('set-pinned-card-summaries handler not registered');
  return handler(event, enabled);
}

describe('local-db:sessions:set-pinned-card-summaries', () => {
  it('boolean 主路径先校验 sender 再通知摘要开关', async () => {
    await invokeSetPinnedCardSummaries({ senderFrame: { url: 'cindy://app' } }, true);
    await vi.dynamicImportSettled();

    expect(assertTrustedAppRendererEvent).toHaveBeenCalledTimes(1);
    expect(h.setPinnedSectionCardMode).toHaveBeenCalledWith(true);
  });

  it('非 boolean 走 INVALID_PARAMS,不改摘要开关', async () => {
    await expect(invokeSetPinnedCardSummaries({}, 'yes')).rejects.toThrow(/INVALID_PARAMS/);
    expect(assertTrustedAppRendererEvent).toHaveBeenCalledTimes(1);
    expect(h.setPinnedSectionCardMode).not.toHaveBeenCalled();
  });

  it('sender 守卫失败时不加载摘要模块', async () => {
    vi.mocked(assertTrustedAppRendererEvent).mockImplementationOnce(() => {
      throw new Error('UNTRUSTED_RENDERER');
    });
    await expect(invokeSetPinnedCardSummaries({}, true)).rejects.toThrow('UNTRUSTED_RENDERER');
    expect(h.setPinnedSectionCardMode).not.toHaveBeenCalled();
  });
});

it('opens a normal renderer task through shared model admission', async () => {
  const admission = vi.fn(async (body: SessionOpenBody) => ({ ...body, agentKind: 'codex' as const,
    model: 'selected-model', providerId: 'selected-provider', effort: '', fastMode: false }));
  setSessionOpeningModelAdmission(admission);
  await invokeCreate({ id: 'normal-open', title: 'Normal task', workspaceKind: 'project', permissionMode: 'auto' });
  expect(admission).toHaveBeenCalledOnce();
  expect(h.sqlite!.prepare('SELECT model, provider_id, effort, permission_mode FROM sessions WHERE id = ?').get('normal-open'))
    .toEqual({ model: 'selected-model', provider_id: 'selected-provider', effort: '', permission_mode: 'auto' });
});
it('does not create a renderer task when common model admission fails', async () => {
  setSessionOpeningModelAdmission(async () => { throw new Error('model unavailable'); });
  await expect(invokeCreate({ id: 'rejected-open', title: 'Rejected task' })).rejects.toThrow('model unavailable');
  expect(h.sqlite!.prepare('SELECT id FROM sessions WHERE id = ?').get('rejected-open')).toBeUndefined();
});

// #11956 / DB tier: exercise the local create IPC and its SQLite row, not just
// admission. With one delayed checkout on a non-current source ref, the old
// handler publishes a base-repo task without waiting for the worktree.
it.each([true, false])('publishes a local ACP task only after successful checkout (%s)', async (ok) => {
  const baseRepo = path.join(h.userDataDir!, 'repo');
  const managedPath = path.join(baseRepo, '.cindy-worktrees', 'fixture');
  await mkdir(baseRepo);
  const request = { sessionId: 'acp-create', baseRepo, name: 'fixture', sourceBranch: 'feature/marker' };
  const checkoutStarted = Promise.withResolvers<void>();
  const checkout = Promise.withResolvers<CreateWorktreeResp>();
  const create = vi.fn((_input: CreateWorktreeReq) => {
    checkoutStarted.resolve();
    return checkout.promise;
  });
  const discard = vi.fn();
  registerSessionIpc(undefined, { localPluginWorktrees: { create, discard } });
  const readRow = h.sqlite!.prepare(
    'SELECT working_dir, worktree_path, agent_kind, provider_id, model FROM sessions WHERE id = ?',
  );
  const creation = invokeCreate({
    id: request.sessionId, agentKind: 'acp', providerId: 'acp-plugin:fixture:marker',
    model: 'fixture-model', workspaceKind: 'project', workingDir: baseRepo,
    localPluginWorktree: { name: request.name, sourceBranch: request.sourceBranch },
  });
  const completion = ok
    ? expect(creation).resolves.toMatchObject({ workingDir: normalizeWorkingDirForStorage(managedPath) })
    : expect(creation).rejects.toThrow('Could not create the task worktree');
  try {
    await Promise.race([checkoutStarted.promise, creation]);
    expect(create).toHaveBeenCalledExactlyOnceWith({
      ...request, baseRepo: normalizeWorkingDirForStorage(baseRepo),
    }, expect.any(Function));
    expect(readRow.get(request.sessionId)).toBeUndefined();
  } finally {
    checkout.resolve(ok
      ? { ok: true, meta: { ...request, path: managedPath, branch: 'cindy/fixture', createdAt: '2026-01-01T00:00:00.000Z' } }
      : { ok: false, error: { kind: 'unknown', message: 'fixture checkout failed' } });
    await completion;
  }
  const storedPath = normalizeWorkingDirForStorage(managedPath);
  expect(readRow.get(request.sessionId)).toEqual(ok
    ? { working_dir: storedPath, worktree_path: storedPath, agent_kind: 'acp',
        provider_id: 'acp-plugin:fixture:marker', model: 'fixture-model' }
    : undefined);
});

// 2026-12-01 regression (DB tier): holding sendToSessionLock across a slow localPluginWorktree
// checkout triggered 30s lock warnings and 300s watchdog bail-outs, silently dropping mutual
// exclusion before the final DB insert. Basis: real local-db:sessions:create + withSendToSessionLock.
// Minimal failing input: slow localPluginWorktree create + concurrent duplicate create + racing
// external claim before checkout resolves.
it('releases sendToSessionLock during slow local ACP worktree checkout while fencing duplicates and racing claims', async () => {
  const baseRepo = path.join(h.userDataDir!, 'repo-unlocked-checkout');
  const managedPath = path.join(baseRepo, '.cindy-worktrees', 'fixture');
  await mkdir(baseRepo);
  const request = { sessionId: 'acp-slow-checkout', baseRepo, name: 'fixture', sourceBranch: 'main' };
  const checkoutStarted = Promise.withResolvers<void>();
  const checkout = Promise.withResolvers<CreateWorktreeResp>();
  const create = vi.fn(() => {
    checkoutStarted.resolve();
    return checkout.promise;
  });
  const discard = vi.fn(async (_sid: string, _path: string, canRemove: () => Promise<boolean>) => canRemove());
  setSessionRouteLockImplementation(withSendToSessionLock);
  registerSessionIpc(undefined, { localPluginWorktrees: { create, discard } });
  const body = {
    id: request.sessionId, agentKind: 'acp', providerId: 'acp-plugin:fixture:marker',
    model: 'fixture-model', workspaceKind: 'project', workingDir: baseRepo,
    localPluginWorktree: { name: request.name, sourceBranch: request.sourceBranch },
  };
  const creation = invokeCreate(body);
  try {
    await Promise.race([checkoutStarted.promise, creation]);
    // Route lock must NOT stay held during the long worktree checkout: another caller
    // can acquire and release it immediately while worktrees.create is still blocked.
    await expect(
      withSendToSessionLock(request.sessionId, async () => 'acquired-while-checkout-in-flight'),
    ).resolves.toBe('acquired-while-checkout-in-flight');
    await vi.waitFor(() => expect(hasSendToSessionLock(request.sessionId)).toBe(false), { interval: 1 });
    // Duplicate concurrent create for the same id is fenced before a second checkout starts.
    await expect(invokeCreate(body)).rejects.toThrow('The task already exists');
    expect(create).toHaveBeenCalledOnce();
    // Simulate a racing non-worktree create claiming the same session id in a different dir.
    await invokeCreate({
      id: request.sessionId, agentKind: 'codex', model: 'm',
      workspaceKind: 'dialogue', workingDir: path.join(h.userDataDir!, 'other-dir'),
    });
    checkout.resolve({
      ok: true,
      meta: { ...request, path: managedPath, branch: 'cindy/fixture', createdAt: '2026-01-01T00:00:00.000Z' },
    });
    await expect(creation).rejects.toThrow('The task already exists');
    expect(discard).toHaveBeenCalledOnce();
    expect(await discard.mock.results[0].value).toBe(true);
    await vi.waitFor(() => expect(hasSendToSessionLock(request.sessionId)).toBe(false), { interval: 1 });
  } finally {
    checkout.resolve({ ok: false, error: { kind: 'unknown', message: 'cleanup' } });
    await creation.catch(() => undefined);
    setSessionRouteLockImplementation(null);
  }
});

// 2026-11-25: an engine on another computer of the same account still works in this computer's files,
// so the checkout happens here like any local task; the row keeps the engine's location.
it('provisions the local worktree when the plugin engine runs on another computer', async () => {
  const baseRepo = path.join(h.userDataDir!, 'repo-remote-engine');
  const managedPath = path.join(baseRepo, '.cindy-worktrees', 'fixture');
  await mkdir(baseRepo);
  const create = vi.fn(async (input: CreateWorktreeReq): Promise<CreateWorktreeResp> => ({
    ok: true, meta: { ...input, path: managedPath, branch: 'cindy/fixture', createdAt: '2026-01-01T00:00:00.000Z' },
  }));
  registerSessionIpc(undefined, { localPluginWorktrees: { create, discard: vi.fn() } });
  await expect(invokeCreate({
    id: 'acp-remote-engine', agentKind: 'acp', providerId: 'acp-plugin:fixture:marker',
    model: 'fixture-model', workspaceKind: 'project', workingDir: baseRepo, agentDeviceId: 'other-computer',
    localPluginWorktree: { name: 'fixture', sourceBranch: 'main' },
  })).resolves.toMatchObject({ workingDir: normalizeWorkingDirForStorage(managedPath) });
  expect(create).toHaveBeenCalledOnce();
  expect(h.sqlite!.prepare('SELECT worktree_path, agent_device_id FROM sessions WHERE id = ?').get('acp-remote-engine'))
    .toEqual({ worktree_path: normalizeWorkingDirForStorage(managedPath), agent_device_id: 'other-computer' });
});

it.each([{ remoteHostId: 'ssh-host' }, { orcaRole: 'worker' }])(
  'rejects local ACP worktree provisioning for %j before any Git or task write',
  async (placement) => {
    const create = vi.fn();
    registerSessionIpc(undefined, { localPluginWorktrees: { create, discard: vi.fn() } });
    await expect(invokeCreate({
      id: 'wrong-placement', agentKind: 'acp', providerId: 'acp-plugin:fixture:marker',
      model: 'fixture-model', workspaceKind: 'project', workingDir: h.userDataDir,
      localPluginWorktree: { name: 'fixture', sourceBranch: 'main' },
      ...placement,
    })).rejects.toThrow('INVALID_PARAMS');
    expect(create).not.toHaveBeenCalled();
    expect(h.sqlite!.prepare('SELECT id FROM sessions WHERE id = ?').get('wrong-placement')).toBeUndefined();
  },
);

// DB tier, T08b/F6: real IPC and route lock; only bootstrap IO is deferred.
// Previous tests began after creation, missing the terminal/create lock inversion.
describe('terminal intent during session creation', () => {
  function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    return { promise, resolve };
  }
  function creationFixture() {
    const holds = new Map<string, ReturnType<typeof deferred>>();
    const entered: string[] = [];
    const broadcast = vi.fn();
    registerMakerSessionCreateHandler({ handle: (name: string, handler: (...args: unknown[]) => unknown) => h.handlers.set(name, handler) } as never, {
      creationOwner: () => h.client!, withSessionLock: withSendToSessionLock,
      bootstrapSession: async opts => {
        const hold = deferred(); holds.set(opts.id!, hold); entered.push(opts.id!);
        await hold.promise;
        return { session: { id: opts.id!, agentKind: 'codex', workDir: opts.workingDir, capabilities: {} },
          didInjectOrcaInstructions: false, didInjectProjectContext: false };
      },
      markOrcaRoleIfNeeded: async () => {}, markKnownNonOrcaIfApplicable() {},
      sendWorkerReadyMessage: vi.fn(), broadcastSessionCreated: broadcast,
      logCreateSession() {}, warnStderr() {},
    });
    setSessionRouteLockImplementation(withSendToSessionLock);
    return { holds, entered, broadcast,
      start: (id = 'codex-local') => Promise.resolve(h.handlers.get(MAKER_INVOKE.CREATE_SESSION)!({}, {
        id, agentKind: 'codex', model: 'm', workspaceKind: 'dialogue', workingDir: '/fixture',
      })) };
  }
  it.each([['update', 'archived'], ['update', 'deleted'], ['patch-meta', 'archived'], ['patch-meta', 'deleted']] as const)('%s commits %s and rejects creation before held ensure finishes', async (surface, status) => {
    const f = creationFixture(); let failure: unknown;
    const opening = f.start().catch(error => { failure = error; });
    await vi.waitFor(() => expect(f.entered).toEqual(['codex-local']), { interval: 1 });
    const oldHold = f.holds.get('codex-local')!;
    const terminal = surface === 'update' ? invokeUpdate('codex-local', { status }) : invokePatchMeta('codex-local', { status });
    try {
      await vi.waitFor(() => expect(String(failure)).toContain('REMOTE_AGENT_EXPIRED'), { interval: 1, timeout: 100 });
      await terminal;
      expect(h.sqlite!.prepare('SELECT status FROM sessions WHERE id=?').get('codex-local')).toEqual({ status });
      expect(h.runtimeCleanup).toHaveBeenCalledExactlyOnceWith('codex-local');
      expect(f.broadcast).not.toHaveBeenCalled();
    } finally { oldHold.resolve(); await Promise.all([opening, terminal]); }
    expect(f.broadcast).not.toHaveBeenCalled();
  });
  it('does not cancel for nonterminal or invalid updates', async () => {
    const f = creationFixture(); let state = 'pending';
    const opening = f.start().then(() => { state = 'resolved'; }, () => { state = 'rejected'; });
    await vi.waitFor(() => expect(f.entered).toHaveLength(1), { interval: 1 });
    try {
      await invokeUpdate('codex-local', { title: 'still active' });
      await expect(invokeUpdate('codex-local', { status: 'archived', notificationsMuted: 'yes' })).rejects.toThrow();
      await expect(invokeUpdate('codex-local', { status: 'deleted', contextWindowBudget: -1 })).rejects.toThrow();
      expect(state).toBe('pending');
    } finally { f.holds.get('codex-local')!.resolve(); await opening; }
    expect(state).toBe('resolved');
  });
  it('rejects stale-owner and protected Bot terminal intent without cancellation', async () => {
    const f = creationFixture(); let state = 'pending';
    const opening = f.start('codex-local').then(() => { state = 'resolved'; }, () => { state = 'rejected'; });
    const bot = f.start('bot-local');
    await vi.waitFor(() => expect(f.entered).toHaveLength(2), { interval: 1 });
    try {
      await expect(invokeUpdate('bot-local', { status: 'archived' })).rejects.toThrow('PRECONDITION_FAILED');
      h.captureOwnerScope = true; h.ownerCurrent = false;
      await expect(invokeUpdate('codex-local', { status: 'deleted' })).rejects.toThrow('Session owner changed');
      expect(state).toBe('pending');
    } finally {
      h.ownerCurrent = true; f.holds.get('bot-local')!.resolve(); f.holds.get('codex-local')!.resolve();
      await Promise.all([opening, bot]);
    }
    expect(state).toBe('resolved');
  });
  it('does not cancel the prior owner when another account has the same UUID', async () => {
    const f = creationFixture(); let state = 'pending';
    const opening = f.start().then(() => { state = 'resolved'; }, () => { state = 'rejected'; });
    await vi.waitFor(() => expect(f.entered).toHaveLength(1), { interval: 1 });
    const original = h.client!;
    h.client = { drizzle: h.db! };
    let queued!: () => void;
    const locked = new Promise<void>(resolve => { queued = resolve; });
    setSessionRouteLockImplementation((id, task) => { queued(); return withSendToSessionLock(id, task); });
    const terminal = invokeUpdate('codex-local', { status: 'deleted' });
    try {
      await locked;
      expect(state).toBe('pending');
    } finally {
      h.client = original; f.holds.get('codex-local')!.resolve();
      await opening; await terminal;
    }
    expect(state).toBe('resolved');
  });
  it('late old ensure cannot publish or cancel a newer same-ID creation or sibling', async () => {
    const f = creationFixture();
    const old = f.start().catch(error => error);
    const sibling = f.start('cc-local');
    await vi.waitFor(() => expect(f.entered).toHaveLength(2), { interval: 1 });
    const oldHold = f.holds.get('codex-local')!;
    let archived = false;
    const terminal = invokeUpdate('codex-local', { status: 'archived' }).then(() => { archived = true; });
    try {
      await vi.waitFor(() => expect(archived).toBe(true), { interval: 1, timeout: 100 });
      expect(String(await old)).toContain('REMOTE_AGENT_EXPIRED');
      const fresh = f.start();
      await vi.waitFor(() => expect(f.entered).toHaveLength(3), { interval: 1 });
      oldHold.resolve(); await Promise.resolve(); await Promise.resolve();
      expect(f.broadcast).not.toHaveBeenCalled();
      f.holds.get('codex-local')!.resolve(); f.holds.get('cc-local')!.resolve();
      await Promise.all([fresh, sibling]);
      expect(f.broadcast.mock.calls.map(call => call[0]).sort()).toEqual(['cc-local', 'codex-local']);
    } finally { oldHold.resolve(); for (const hold of f.holds.values()) hold.resolve(); await Promise.all([old, sibling, terminal]); }
  });
  // L342, SQLite tier. The real task-status writer must retire the deferred
  // credential registration before a later close or its timer can apply it.
  it.each(['archived', 'deleted'] as const)('%s retires a deferred credential selection without dispatch', async status => {
    const sessionId = 'codex-local';
    const wake = vi.fn();
    const persistRoute = vi.fn(async () => {});
    const credential = new PendingCredentialSwitchService({
      maker: { listActiveSessions: () => [], closeSession: async () => {} },
      onApplied: wake,
      persistRoute,
    });
    setSessionRuntimeCleanup(createSessionRuntimeCleanup({
      cancelPendingRemoteStart: () => {},
      discardWorkingDirectoryRecovery: () => {},
      clearDeferredCredentialSelection: id => credential.clearDeferredSelection(id),
      broadcastSessionRuntimeProjection: async () => {},
      log: { debug() {} },
    }));
    credential.register(sessionId, {
      model: 'next', providerId: 'next-source', agentKind: 'codex',
      deferredSelection: { agentKind: 'codex', effort: 'high', fastMode: true, clearScheduledBaseline: false },
    });
    try {
      expect((await patchSessionMetaInDb(sessionId, { status })).status).toBe(status);
      expect(credential.has(sessionId)).toBe(false);
      await credential.onTurnSettled(sessionId);
      expect(persistRoute).not.toHaveBeenCalled();
      expect(wake).not.toHaveBeenCalled();
    } finally {
      credential.clear(sessionId);
    }
  });

  it('patch-meta checks authorization before cancelling a held creation', async () => {
    const f = creationFixture(); let failure: unknown, denied: unknown;
    const opening = f.start().catch(error => { failure = error; });
    await vi.waitFor(() => expect(f.entered).toHaveLength(1), { interval: 1 });
    const terminal = patchSessionMetaInDb('codex-local', { status: 'deleted' }, {
      beforeWrite: () => { throw new Error('not authorized'); },
    }).catch(error => { denied = error; });
    try {
      await vi.waitFor(() => expect(String(denied)).toContain('not authorized'), { interval: 1, timeout: 100 });
      expect(failure).toBeUndefined();
      expect(h.runtimeCleanup).not.toHaveBeenCalled();
    } finally { f.holds.get('codex-local')!.resolve(); await Promise.all([opening, terminal]); }
    expect(failure).toBeUndefined();
  });

});

/**
 * The two writers of a task's context window budget (checkpoint 3b-2): the desktop's own budget chip
 * saves through local-db:sessions:update (updateSessionInDb), a remote set-* mirror through
 * persistSessionFields (persistSessionFieldsWith, which the Node Host's /sessions/update uses for a
 * budget). A budget-only change ends the same on both: task row, budget preference, the runtime hook's
 * previous / next, broadcasts in order, and whether it throws. The two known differences are pinned as
 * they are (release table docs/host/personal-migration-release-table.md, section 2, "任务窗口预算的两条写入路径").
 * Whoever changes one writer and not the other turns a case here red.
 * - Tier: unit, through the registered IPC handler and the exported writer over a full sessions table.
 */
describe('a budget-only change through updateSessionInDb and through persistSessionFields', () => {
  const run = async (writer: 'update' | 'persist', setup: { stored: number | null; failWrite?: boolean; id?: string }, next: number | null) => {
    const id = setup.id ?? 'cc-local';
    writeSessionContextWindowBudget(id, setup.stored);
    const log: unknown[] = [];
    h.tapWindowBroadcast.mockImplementation((channel: string, payload: unknown) => { log.push(['broadcast', channel, payload]); });
    h.handlers.clear();
    registerSessionIpc(undefined, {
      closeIdleSessionForMove: h.closeIdleSessionForMove,
      applyContextWindowBudget: async (sessionId, change) => { log.push(['apply', sessionId, change]); },
    });
    if (setup.failWrite) {
      vi.mocked(writeSessionContextWindowBudget).mockImplementationOnce(() => {
        throw new Error('session context budget settings file is unreadable');
      });
    }
    const rowBefore = JSON.stringify(h.sqlite!.prepare('SELECT * FROM sessions WHERE id = ?').get(id));
    let error: string | null = null;
    try {
      if (writer === 'update') await invokeUpdate(id, { contextWindowBudget: next });
      else await persistSessionFields(id, { contextWindowBudget: next });
    } catch (caught) {
      error = caught instanceof Error ? caught.message : String(caught);
    }
    return {
      error,
      rowUnchanged: JSON.stringify(h.sqlite!.prepare('SELECT * FROM sessions WHERE id = ?').get(id)) === rowBefore,
      budget: readSessionContextWindowBudget(id),
      customized: isSessionContextWindowBudgetCustomized(id),
      log,
    };
  };
  const patched = (sessionId: string, contextWindowBudget: number | null) =>
    ['broadcast', 'local-db:sessions:patched', { sessionId, patch: { contextWindowBudget } }];

  it.each([
    ['set from none', { stored: null }, 300_000],
    ['clear', { stored: 300_000 }, null],
    ['the same value again', { stored: 300_000 }, 300_000],
  ] as const)('%s ends the same', async (_name, setup, next) => {
    const viaUpdate = await run('update', setup, next);
    expect(viaUpdate.error).toBeNull();
    expect(viaUpdate.budget).toBe(next);
    expect(viaUpdate.log).toEqual([patched('cc-local', next), ['apply', 'cc-local', { previous: setup.stored, next }]]);
    expect(await run('persist', setup, next)).toEqual(viaUpdate);
  });

  it('known difference: when the preference file refuses the write, only updateSessionInDb has broadcast the unsaved value', async () => {
    const unsaved = { error: 'session context budget settings file is unreadable', rowUnchanged: true, budget: null, customized: false };
    expect(await run('update', { stored: null, failWrite: true }, 300_000))
      .toEqual({ ...unsaved, log: [patched('cc-local', 300_000)] });
    expect(await run('persist', { stored: null, failWrite: true }, 300_000)).toEqual({ ...unsaved, log: [] });
  });

  it('known difference: for a task that does not exist, updateSessionInDb answers NOT_FOUND and persistSessionFields writes the preference', async () => {
    expect(await run('update', { stored: null, id: 'missing-task' }, 300_000))
      .toEqual({ error: '[NOT_FOUND] Session 不存在', rowUnchanged: true, budget: null, customized: false, log: [] });
    expect(await run('persist', { stored: null, id: 'missing-task' }, 300_000)).toEqual({
      error: null, rowUnchanged: true, budget: 300_000, customized: true,
      log: [patched('missing-task', 300_000), ['apply', 'missing-task', { previous: null, next: 300_000 }]],
    });
  });
});

// DB tier: a main conversation in its teammate's workspace stays in the
// phone summary while unread, unlike a channel in that same workspace. The real
// DB reader and summary projection cover the link role, not a preclassified mock.
it('counts an unread teammate main conversation without counting its channel result', async () => {
  const dir = '/cindy-test/owners/owner/bots/teammate/workspace';
  const insert = h.sqlite!.prepare(
    "INSERT INTO sessions (id, source, working_dir, created_at, updated_at) VALUES (?, 'bot', ?, 1, 1)",
  );
  insert.run('main-chat', dir);
  insert.run('channel-chat', dir);
  const link = h.sqlite!.prepare("INSERT INTO bot_session_links (session_id, bot_id, role) VALUES (?, 'teammate', ?)");
  link.run('main-chat', 'canonical');
  link.run('channel-chat', 'channel');
  const rows = ['main-chat', 'channel-chat'].map((sessionId) => ({
    sessionId, title: sessionId, phase: 'completed', attention: true,
  }) as AgentIslandSessionSnapshot);
  const facts = new Map(await Promise.all(rows.map(async ({ sessionId }) =>
    [sessionId, await readSessionInboxFacts(sessionId)] as const)));
  const summary = (candidates: AgentIslandSessionSnapshot[]) =>
    projectHostTaskActivity(keepInboxCountedTasks(candidates, (id) => facts.get(id), 10));
  expect(summary(rows)).toMatchObject({ unreadCount: 1, selected: { sessionId: 'main-chat' } });
  expect(summary([{ ...rows[0]!, attention: false }, rows[1]!])).toMatchObject({
    unreadCount: 0, selected: null,
  });
});

// DB tier: exercise both production write channels and their authoritative persisted/broadcast pair.
describe('task snooze persistence', () => {
  it.each([invokeUpdate, invokePatchMeta])('saves deferral without activity or lifecycle effects', async (invoke) => {
    const snoozedUntil = new Date(Date.now() + 3600000).toISOString();
    const updated = await invoke('codex-local', { snoozedUntil });
    expect(updated).toMatchObject({ snoozedUntil, snoozedAt: expect.any(String), status: 'active', updatedAt: new Date(1).toISOString() });
    expect(h.sqlite!.prepare('SELECT snoozed_until AS until, snoozed_at AS at FROM sessions WHERE id = ?').get('codex-local'))
      .toEqual({ until: Date.parse(snoozedUntil), at: expect.any(Number) });
    expect(h.tapWindowBroadcast).toHaveBeenCalledWith('local-db:sessions:patched', expect.objectContaining({
      sessionId: 'codex-local', patch: expect.objectContaining({ snoozedUntil, snoozedAt: expect.any(String) }),
    }));
    expect(h.runtimeCleanup).not.toHaveBeenCalled();
    await expect(invoke('codex-local', { snoozedUntil: null })).resolves.toMatchObject({ snoozedUntil: null, snoozedAt: null });
    await expect(invoke('codex-local', { snoozedUntil: '9999-12-31T23:59:59.999Z' })).resolves.toMatchObject({
      snoozedUntil: '9999-12-31T23:59:59.999Z', snoozedAt: expect.any(String),
    });
    await invoke('codex-local', { status: 'archived' });
    await expect(invoke('codex-local', { status: 'active' })).resolves.toMatchObject({ status: 'active', snoozedUntil: null, snoozedAt: null });
  });
  // Agent snooze_sessions (2026-11-22 parity): the batch writes through the UI's
  // patch-meta path, checks every id first, and reports what a mid-batch failure left written.
  it('snoozes an Agent batch only after every task is present and not deleted', async () => {
    const until = new Date(Date.now() + 3600000).toISOString();
    const snoozed = () => h.sqlite!.prepare("SELECT id, snoozed_until AS until FROM sessions WHERE id IN ('cc-local','codex-local') ORDER BY id").all();
    await expect(setSessionsSnoozeInDb(['cc-local', 'missing'], until)).rejects.toThrow(/NOT_FOUND|不存在/);
    h.sqlite!.prepare("UPDATE sessions SET status = 'deleted' WHERE id = 'pi-local'").run();
    await expect(setSessionsSnoozeInDb(['cc-local', 'pi-local'], until)).rejects.toThrow(/PRECONDITION_FAILED|已删除/);
    expect(snoozed()).toEqual([{ id: 'cc-local', until: null }, { id: 'codex-local', until: null }]);

    let calls = 0;
    const result = await setSessionsSnoozeInDb(['cc-local', 'codex-local'], until, async () => {
      if (++calls === 2) throw new Error('TASK_ACTION_AUTHORIZATION_EXPIRED');
    });
    expect(result).toMatchObject({ changed: [{ sessionId: 'cc-local', snoozedUntil: until }], error: { sessionId: 'codex-local' } });
    expect(snoozed()).toEqual([{ id: 'cc-local', until: Date.parse(until) }, { id: 'codex-local', until: null }]);
    expect(h.tapWindowBroadcast).toHaveBeenCalledWith('local-db:sessions:patched', expect.objectContaining({
      sessionId: 'cc-local', patch: expect.objectContaining({ snoozedUntil: until }),
    }));

    await expect(setSessionsSnoozeInDb(['cc-local', 'codex-local'], null)).resolves.toEqual({ changed: [
      expect.objectContaining({ sessionId: 'cc-local', snoozedUntil: null }),
      expect.objectContaining({ sessionId: 'codex-local', snoozedUntil: null }),
    ] });
  });
  // PR #12041 review: authorization revoked while patch-meta waits must stop the
  // final write, as for deletion; the async pre-check alone is not enough.
  it('rechecks the task action right before each snooze write', async () => {
    const until = new Date(Date.now() + 3600000).toISOString();
    // The async pre-check passes for both items; the second is revoked only after it.
    let item = 0;
    let revoked = false;
    const result = await setSessionsSnoozeInDb(['cc-local', 'codex-local'], until, async () => {
      if (++item === 2) queueMicrotask(() => { revoked = true; });
    }, () => {
      if (revoked) throw new Error('TASK_ACTION_AUTHORIZATION_EXPIRED');
    });
    expect(result).toMatchObject({ changed: [{ sessionId: 'cc-local' }], error: { sessionId: 'codex-local' } });
    expect(h.sqlite!.prepare("SELECT snoozed_until AS until FROM sessions WHERE id = 'codex-local'").get()).toEqual({ until: null });
  });
  it.each(['not-a-date', '2000-01-01T00:00:00.000Z', 123])('rejects invalid deferral %s without writing', async snoozedUntil => {
    await expect(invokePatchMeta('codex-local', { snoozedUntil })).rejects.toThrow();
    expect(h.sqlite!.prepare('SELECT snoozed_until AS until FROM sessions WHERE id = ?').get('codex-local')).toEqual({ until: null });
  });

  // 2026-11-27 回归：ACP 任务切入智能路由或从路由切到 ACP 后，broadcastSessionRuntimeProjection
  // 与 createSessionRuntimeProjector 此前对 agent_kind='acp' 早退，导致持续托管提示不出现/不消失。
  it('broadcasts and projects modelGroupBinding updates for ACP sessions without inventing built-in runtime fields', async () => {
    const sessionId = 'acp-managed';
    h.sqlite!.prepare(
      `INSERT INTO sessions (id, title, status, agent_kind, model, provider_id, created_at, updated_at)
       VALUES (?, 'ACP task', 'active', 'acp', 'default', 'acp-plugin:echo:echo', 1, 1)`,
    ).run(sessionId);
    const activeBinding = {
      selection: { type: 'route' as const, id: 'r-openai' },
      routeName: 'OpenAI 合并',
      autoSwitch: true,
      pendingSwitch: true as const,
    };
    let currentBinding: typeof activeBinding | null = activeBinding;
    const projectModelGroupBinding = vi.fn(
      (_id: string, _target: { agentKind?: string | null; providerId?: string | null; model?: string | null; agentDeviceId?: string | null }) =>
        currentBinding,
    );
    const projection = createSessionRuntimeProjection({
      broadcastSessionPatched,
      projectModelGroupBinding,
    });
    const projector = createSessionRuntimeProjector({
      projectScheduledPreferences: projection.projectScheduledPreferences,
      runtimePluginsSelected: () => false,
      projectModelGroupBinding: (id, target) => projectModelGroupBinding(id, target) ?? undefined,
    });
    setSessionRuntimeProjector(projector);
    try {
      await projection.broadcastSessionRuntimeProjection(sessionId);
      expect(h.tapWindowBroadcast).toHaveBeenLastCalledWith('local-db:sessions:patched', {
        sessionId,
        patch: { modelGroupBinding: activeBinding },
      });
      const row = await sessionQueries.selectSessionWithCount(getDbClient().drizzle, sessionId);
      const mapped = sessionToCamel(row!);
      expect(mapped.agentKind).toBe('acp');
      expect(mapped.runtimeEffective).toBeUndefined();
      expect(mapped.modelGroupBinding).toEqual(activeBinding);

      // 解除托管或从路由切到 ACP 后必须显式广播 modelGroupBinding: null 清除界面提示。
      currentBinding = null;
      await projection.broadcastSessionRuntimeProjection(sessionId);
      expect(h.tapWindowBroadcast).toHaveBeenLastCalledWith('local-db:sessions:patched', {
        sessionId,
        patch: { modelGroupBinding: null },
      });
    } finally {
      setSessionRuntimeProjector(null);
    }
  });

  // 2026-12-03 regression: clearing an un-restored remote scheduledModelBaseline after a user
  // switch lands on local ACP or local built-in must publish the real DB route (including
  // agentKind='acp' and agentDeviceId=null) so the renderer exits the stale remote projection.
  // Also verifies readAgentSwitchSessionRow returns scheduledModelBaseline for switch intent logic.
  // Production entry: readAgentSwitchSessionRow + createUpdateScheduledPreference. Tier: unit.
  it.each([
    {
      name: 'local ACP row after clearing remote baseline',
      sessionId: 'acp-after-sched',
      agentKind: 'acp',
      model: 'gemini-4-neon',
      providerId: 'acp-plugin:agy:agy',
      effort: 'high',
      expectedPatch: {
        agentKind: 'acp',
        agentDeviceId: null,
        model: 'gemini-4-neon',
        providerId: 'acp-plugin:agy:agy',
        effort: 'high',
        fastMode: false,
        runtimeBaseline: null,
        runtimeEffective: null,
        runtimePending: null,
        runtimeBaselineRecoveryPending: false,
      },
    },
    {
      name: 'local built-in row after clearing remote baseline',
      sessionId: 'codex-after-sched',
      agentKind: 'codex',
      model: 'gpt-5.4',
      providerId: 'openai',
      effort: 'medium',
      expectedPatch: {
        agentKind: 'codex',
        agentDeviceId: null,
        model: 'gpt-5.4',
        providerId: 'openai',
        effort: 'medium',
        runtimeBaselineRecoveryPending: false,
      },
    },
  ])('publishes persisted route when updateScheduledPreference clears baseline: $name', async (example) => {
    const remoteBaseline = JSON.stringify({
      scopeId: 'sched-clear',
      agentKind: 'claude-code',
      agentDeviceId: 'remote-mac',
      model: 'claude-opus-5-5',
      providerId: 'anthropic',
      effort: 'high',
      fastMode: false,
      permissionMode: 'acceptEdits',
    });
    h.sqlite!.prepare(
      `INSERT INTO sessions (id, title, status, agent_kind, agent_device_id, model, provider_id, effort, fast_mode, permission_mode, scheduled_model_baseline, created_at, updated_at)
       VALUES (?, 'After sched', 'active', ?, NULL, ?, ?, ?, 0, 'default', ?, 1, 1)`,
    ).run(example.sessionId, example.agentKind, example.model, example.providerId, example.effort, remoteBaseline);

    const switchRow = await readAgentSwitchSessionRow(example.sessionId);
    expect(switchRow?.scheduledModelBaseline).toBe(remoteBaseline);

    const projection = createSessionRuntimeProjection({ broadcastSessionPatched });
    const updateScheduledPreference = createUpdateScheduledPreference({
      broadcastSessionRuntimeProjection: projection.broadcastSessionRuntimeProjection,
    });
    const cleared = await updateScheduledPreference(example.sessionId, null);
    expect(cleared).toBe(true);
    const lastBroadcast = h.tapWindowBroadcast.mock.calls.at(-1);
    expect(lastBroadcast).toEqual([
      'local-db:sessions:patched',
      {
        sessionId: example.sessionId,
        patch: expect.objectContaining(example.expectedPatch),
      },
    ]);
    // Verify JSON wire round-trip (Device Link / Node Host SSE) retains explicit null clearing fields.
    const serializedPatch = JSON.parse(
      JSON.stringify((lastBroadcast?.[1] as { patch: Record<string, unknown> }).patch),
    ) as Record<string, unknown>;
    expect(serializedPatch).toMatchObject(example.expectedPatch);
  });

  // 测试价值
  // - 生产入口与可观察结果：createSessionRuntimeProjector + projectScheduledPreferences +
  //   projectModelGroupSessionBinding（真实 DB 行映射）；验证存在未恢复的 scheduled_model_baseline 时，
  //   读库投影必须用投影后的 agentDeviceId 与 ACP 路由字段匹配智能路由绑定，不能拿临时物理行覆盖。
  // - Bug／规则依据：2026-12-06 任务「个人版」线上复现——基线在离线 Mac mini、物理行是定时临时本地模型，
  //   createSessionRuntimeProjector 误传物理行 agentDeviceId=null，导致 modelGroupBinding 丢失、按钮变「模型读取失败」。
  // - 现有覆盖缺口：先前测试只验证了无基线 ACP 任务与无绑定的基线投影，未覆盖「基线 + 智能路由绑定」。
  // - 最小失败输入：物理行 codex/xd/auto/null，scheduledModelBaseline 为远程 CC 或本地 ACP，绑定 pickedKey 对应基线。
  // - tier：unit。
  it.each([
    {
      name: 'remote built-in baseline during local scheduled override',
      sessionId: 'sched-remote-mg',
      row: { agentKind: 'codex', agentDeviceId: null, model: 'auto', providerId: 'xd' },
      baseline: {
        scopeId: 's-remote',
        agentKind: 'claude-code' as const,
        agentDeviceId: 'mac-mini',
        model: 'claude-opus-5-5',
        providerId: 'anthropic',
        effort: 'high' as const,
        fastMode: false,
      },
      pickedKey: 'cc\u0000anthropic\u0000claude-opus-5-5\u0000mac-mini',
      routeName: 'Work Main',
    },
    {
      name: 'local ACP baseline during built-in scheduled override',
      sessionId: 'sched-acp-mg',
      row: { agentKind: 'codex', agentDeviceId: 'mac-mini', model: 'auto', providerId: 'xd' },
      baseline: {
        scopeId: 's-acp',
        agentKind: 'acp' as const,
        agentDeviceId: null,
        model: 'gemini-4-neon',
        providerId: 'acp-plugin:agy:agy',
        effort: 'high' as const,
        fastMode: false,
      },
      pickedKey: 'acp\u0000acp-plugin:agy:agy\u0000gemini-4-neon',
      routeName: 'Expert',
    },
  ])('preserves modelGroupBinding from projected scheduled baseline: $name', async (example) => {
    const rawBaseline = JSON.stringify(example.baseline);
    h.sqlite!.prepare(
      `INSERT INTO sessions (id, title, status, agent_kind, agent_device_id, model, provider_id, effort, fast_mode, scheduled_model_baseline, created_at, updated_at)
       VALUES (?, 'Managed Baseline', 'active', ?, ?, ?, ?, 'high', 0, ?, 1, 1)`,
    ).run(example.sessionId, example.row.agentKind, example.row.agentDeviceId, example.row.model, example.row.providerId, rawBaseline);
    const config = {
      routes: [{ id: 'r-main', name: example.routeName, strategy: 'order' as const, candidates: [] }],
    };
    const bindingEntry = { selection: { type: 'route' as const, id: 'r-main' }, pickedKey: example.pickedKey, at: 1 };
    const projection = createSessionRuntimeProjection({ broadcastSessionPatched });
    const projector = createSessionRuntimeProjector({
      projectScheduledPreferences: projection.projectScheduledPreferences,
      runtimePluginsSelected: () => false,
      projectModelGroupBinding: (_id, current) =>
        projectModelGroupSessionBinding({ binding: bindingEntry, config, current }) ?? undefined,
    });
    setSessionRuntimeProjector(projector);
    try {
      const row = await sessionQueries.selectSessionWithCount(getDbClient().drizzle, example.sessionId);
      const mapped = sessionToCamel(row!);
      expect(mapped.agentDeviceId ?? null).toBe(example.baseline.agentDeviceId);
      expect(mapped.modelGroupBinding).toMatchObject({
        selection: { type: 'route', id: 'r-main' },
        routeName: example.routeName,
        autoSwitch: true,
      });
    } finally {
      setSessionRuntimeProjector(null);
    }
  });

  // 测试价值：验证 createRetireScheduledBaseline 在智能路由发前接管离线基线后，原子清除基线、
  // 恢复被定时运行收窄的 permissionMode（含活跃会话实例）并广播最终路由。tier：unit。
  it('retires scheduledModelBaseline, restores narrowed permissionMode, and broadcasts settled route', async () => {
    const sessionId = 'retire-sched-mg';
    const rawBaseline = JSON.stringify({
      scopeId: 's-retire',
      agentKind: 'claude-code',
      agentDeviceId: 'offline-mac',
      model: 'claude-opus-5-5',
      providerId: 'anthropic',
      effort: 'high',
      fastMode: false,
      permissionMode: 'bypassPermissions',
    });
    h.sqlite!.prepare(
      `INSERT INTO sessions (id, title, status, agent_kind, agent_device_id, model, provider_id, effort, fast_mode, permission_mode, scheduled_model_baseline, created_at, updated_at)
       VALUES (?, 'Retire Baseline', 'active', 'codex', NULL, 'gpt-6.2-astra', 'openai', 'high', 0, 'default', ?, 1, 1)`,
    ).run(sessionId, rawBaseline);

    const setPermissionMode = vi.fn(async () => {});
    const projection = createSessionRuntimeProjection({ broadcastSessionPatched });
    const retire = createRetireScheduledBaseline({
      broadcastSessionRuntimeProjection: projection.broadcastSessionRuntimeProjection,
      resolvePermissionMode: (_target, saved) => saved,
      getLiveSession: () => ({ stablePermissionModeState: { mode: 'default' }, setPermissionMode }),
      closeSession: vi.fn(async () => {}),
    });

    // Mismatched expected baseline must no-op.
    expect(await retire(sessionId, '{"wrong":true}', {
      agentKind: 'codex', providerId: 'openai', model: 'gpt-6.2-astra', agentDeviceId: null,
    })).toBe(false);

    expect(await retire(sessionId, rawBaseline, {
      agentKind: 'codex', providerId: 'openai', model: 'gpt-6.2-astra', agentDeviceId: null,
    })).toBe(true);

    const stored = h.sqlite!.prepare(
      'SELECT scheduled_model_baseline AS baseline, permission_mode AS permissionMode FROM sessions WHERE id = ?',
    ).get(sessionId) as { baseline: string | null; permissionMode: string };
    expect(stored).toEqual({ baseline: null, permissionMode: 'bypassPermissions' });
    expect(setPermissionMode).toHaveBeenCalledWith('bypassPermissions');
    expect(h.tapWindowBroadcast).toHaveBeenLastCalledWith('local-db:sessions:patched', {
      sessionId,
      patch: expect.objectContaining({
        agentDeviceId: null,
        permissionMode: 'bypassPermissions',
        runtimeBaselineRecoveryPending: false,
      }),
    });
  });

  // 测试价值：活跃引擎拒绝恢复的权限档时，createRetireScheduledBaseline 曾吞掉错误，基线已清、
  // 界面显示恢复档，引擎却继续按定时档跑后续回合；须关闭该实例，让下一回合按落定的档重建。tier：unit。
  it('closes the live session when it rejects the restored permissionMode', async () => {
    const sessionId = 'retire-sched-live-reject';
    const rawBaseline = JSON.stringify({
      scopeId: 's-retire-reject',
      agentKind: 'claude-code',
      agentDeviceId: 'offline-mac',
      model: 'claude-opus-5-5',
      providerId: 'anthropic',
      effort: 'high',
      fastMode: false,
      permissionMode: 'plan',
    });
    h.sqlite!.prepare(
      `INSERT INTO sessions (id, title, status, agent_kind, agent_device_id, model, provider_id, effort, fast_mode, permission_mode, scheduled_model_baseline, created_at, updated_at)
       VALUES (?, 'Retire Reject', 'active', 'codex', NULL, 'gpt-6.2-astra', 'openai', 'high', 0, 'acceptEdits', ?, 1, 1)`,
    ).run(sessionId, rawBaseline);

    const live = {
      stablePermissionModeState: { mode: 'acceptEdits' },
      setPermissionMode: vi.fn(async () => { throw new Error('set_config_option failed'); }),
    };
    const closeSession = vi.fn(async () => {});
    const projection = createSessionRuntimeProjection({ broadcastSessionPatched });
    const retire = createRetireScheduledBaseline({
      broadcastSessionRuntimeProjection: projection.broadcastSessionRuntimeProjection,
      resolvePermissionMode: (_target, saved) => saved,
      getLiveSession: () => live,
      closeSession,
    });

    expect(await retire(sessionId, rawBaseline, {
      agentKind: 'codex', providerId: 'openai', model: 'gpt-6.2-astra', agentDeviceId: null,
    })).toBe(true);

    expect(live.setPermissionMode).toHaveBeenCalledWith('plan');
    expect(closeSession).toHaveBeenCalledWith(sessionId);
    expect(h.sqlite!.prepare(
      'SELECT scheduled_model_baseline AS baseline, permission_mode AS permissionMode FROM sessions WHERE id = ?',
    ).get(sessionId)).toEqual({ baseline: null, permissionMode: 'plan' });
  });

  // 2026-11-27 回归：globalMemoryTidyRuntime 曾向 broadcastSessionPatched 传数字 updatedAt，
  // 落进 renderer 后触发 useCCSessionsAllStatuses 的 b.updatedAt.localeCompare 崩溃。
  it('normalizes numeric updatedAt timestamps to ISO strings in broadcastSessionPatched', () => {
    const ts = 1_786_500_050_000;
    broadcastSessionPatched('cc-local', { status: 'archived', updatedAt: ts });
    expect(h.tapWindowBroadcast).toHaveBeenLastCalledWith('local-db:sessions:patched', {
      sessionId: 'cc-local',
      patch: { status: 'archived', updatedAt: new Date(ts).toISOString() },
    });
  });
});

// 2026-11-30 回归：远控 patch-meta 与本机 update 必须和批量归档一样拒绝运行中任务，
// 避免写入 archived 后 worktree 回收调用 closeSession 中途掐断活跃 turn。
describe('busy archive guard', () => {
  const insertActive = (id: string, extra = '') => {
    h.sqlite!.exec(
      `INSERT INTO sessions (id, title, status, agent_kind, model, working_dir, workspace_kind, created_at, updated_at)
       VALUES ('${id}', '${id}', 'active', 'codex', 'm', '/repo/busy', 'project', 1, 1);${extra}`,
    );
  };

  it.each([
    ['patch-meta', { status: 'archived' }],
    ['patch-meta', { status: 'archived', discardWorktreeChanges: true }],
    ['patch-meta', { status: 'archived', title: 'renamed while running' }],
    ['update', { status: 'archived' }],
    ['update', { status: 'archived', discardWorktreeChanges: true }],
    ['update', { status: 'archived', title: 'renamed while running', workingDir: '/repo/moved' }],
  ] as const)('rejects %s archive for a busy task (%j) before any side effect', async (surface, patch) => {
    insertActive('busy');
    const call = surface === 'update' ? invokeUpdate('busy', patch) : invokePatchMeta('busy', patch);
    await expect(call).rejects.toThrow(`[PRECONDITION_FAILED] ${TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE}`);
    expect(h.sqlite!.prepare('SELECT status, title, working_dir FROM sessions WHERE id = ?').get('busy')).toEqual({
      status: 'active',
      title: 'busy',
      working_dir: '/repo/busy',
    });
    expect(h.requestRecycle).not.toHaveBeenCalled();
    expect(h.runtimeCleanup).not.toHaveBeenCalled();
    expect(h.closeSession).not.toHaveBeenCalled();
    expect(h.closeIdleSessionForMove).not.toHaveBeenCalled();
    expect(h.tapWindowBroadcast).not.toHaveBeenCalled();
  });

  it('fails closed when registerSessionIpc is missing an archive busy predicate', async () => {
    registerSessionIpc();
    await expect(invokePatchMeta('codex-local', { status: 'archived' })).rejects.toThrow(
      `[PRECONDITION_FAILED] ${TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE}`,
    );
    await expect(invokeUpdate('codex-local', { status: 'archived' })).rejects.toThrow(
      `[PRECONDITION_FAILED] ${TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE}`,
    );
    expect(h.sqlite!.prepare('SELECT status FROM sessions WHERE id = ?').get('codex-local')).toEqual({
      status: 'active',
    });
    expect(h.requestRecycle).not.toHaveBeenCalled();
  });

  it.each(['patch-meta', 'update'] as const)('rechecks busy status after waiting on the session route lock (%s)', async (surface) => {
    let busyNow = false;
    registerSessionIpc(undefined, {
      isBusyForArchive: (id) => id === 'codex-local' && busyNow,
      closeIdleSessionForMove: h.closeIdleSessionForMove,
    });
    setSessionRouteLockImplementation(withSendToSessionLock);
    let releaseLock!: () => void;
    const locked = new Promise<void>((resolve) => { releaseLock = resolve; });
    let enteredLock!: () => void;
    const lockHeld = new Promise<void>((resolve) => { enteredLock = resolve; });
    const holder = withSendToSessionLock('codex-local', async () => {
      enteredLock();
      await locked;
    });
    await lockHeld;
    const attempt = surface === 'update'
      ? invokeUpdate('codex-local', { status: 'archived' })
      : invokePatchMeta('codex-local', { status: 'archived' });
    const settled = expect(attempt).rejects.toThrow(`[PRECONDITION_FAILED] ${TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE}`);
    busyNow = true;
    releaseLock();
    await Promise.all([holder, settled]);
    expect(h.sqlite!.prepare('SELECT status FROM sessions WHERE id = ?').get('codex-local')).toEqual({
      status: 'active',
    });
    expect(h.requestRecycle).not.toHaveBeenCalled();
    expect(h.runtimeCleanup).not.toHaveBeenCalled();
    expect(h.tapWindowBroadcast).not.toHaveBeenCalled();
  });

  it.each(['patch-meta', 'update'] as const)('does not cancel in-flight session creation when archiving a busy task (%s)', async (surface) => {
    insertActive('busy');
    let releaseBootstrap!: () => void;
    const hold = new Promise<void>((resolve) => { releaseBootstrap = resolve; });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    registerMakerSessionCreateHandler(
      { handle: (name: string, handler: (...args: unknown[]) => unknown) => h.handlers.set(name, handler) } as never,
      {
        creationOwner: () => h.client!,
        withSessionLock: withSendToSessionLock,
        bootstrapSession: async (opts) => {
          entered();
          await hold;
          return {
            session: { id: opts.id!, agentKind: 'codex', workDir: opts.workingDir, capabilities: {} },
            didInjectOrcaInstructions: false,
            didInjectProjectContext: false,
          };
        },
        markOrcaRoleIfNeeded: async () => {},
        markKnownNonOrcaIfApplicable() {},
        sendWorkerReadyMessage: vi.fn(),
        broadcastSessionCreated: vi.fn(),
        logCreateSession() {},
        warnStderr() {},
      },
    );
    setSessionRouteLockImplementation(withSendToSessionLock);
    let state = 'pending';
    const opening = Promise.resolve(
      h.handlers.get(MAKER_INVOKE.CREATE_SESSION)!({}, {
        id: 'busy', agentKind: 'codex', model: 'm', workspaceKind: 'project', workingDir: '/repo/busy',
      }),
    ).then(() => { state = 'resolved'; }, () => { state = 'rejected'; });
    await started;
    try {
      const attempt = surface === 'update'
        ? invokeUpdate('busy', { status: 'archived' })
        : invokePatchMeta('busy', { status: 'archived' });
      await expect(attempt).rejects.toThrow(`[PRECONDITION_FAILED] ${TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE}`);
      expect(state).toBe('pending');
    } finally {
      releaseBootstrap();
      await opening;
    }
    expect(state).toBe('resolved');
    expect(h.sqlite!.prepare('SELECT status FROM sessions WHERE id = ?').get('busy')).toEqual({
      status: 'active',
    });
  });

  it('still allows deleting a busy task and closing a busy linked follow-up', async () => {
    insertActive('busy');
    h.sqlite!.exec(`
      UPDATE sessions SET source = 'side-chat', parent_session_id = 'cc-local',
        side_chat_promoted = 1, orca_role = 'lead' WHERE id = 'busy';
    `);
    const cleanup = vi.fn(async () => undefined);
    setSideChatArchiveCleanup(cleanup);
    await expect(
      invokePatchMeta('busy', { status: 'archived', archiveSideChatParentId: 'cc-local' }),
    ).resolves.toMatchObject({ status: 'archived', parentSessionId: 'cc-local', orcaRole: null });
    expect(cleanup).toHaveBeenCalledOnce();

    h.sqlite!.prepare("UPDATE sessions SET status = 'active', source = 'desktop', side_chat_promoted = 0, parent_session_id = NULL WHERE id = 'busy'").run();
    await expect(invokePatchMeta('busy', { status: 'deleted' })).resolves.toMatchObject({ status: 'deleted' });
    h.sqlite!.prepare("UPDATE sessions SET status = 'active' WHERE id = 'busy'").run();
    await expect(invokeUpdate('busy', { status: 'deleted' })).resolves.toMatchObject({ status: 'deleted' });
  });

  it('reports definite PRECONDITION_FAILED through createRemoteSessionsStatusSetter without archiving later items', async () => {
    insertActive('busy');
    const setStatus = createRemoteSessionsStatusSetter({
      captureAccess: () => () => {},
      invoke: async (_deviceId, channel, args) => {
        const handler = h.handlers.get(channel);
        if (!handler) throw new Error(`missing handler ${channel}`);
        try {
          return { ok: true, result: await handler({}, ...args) };
        } catch (error) {
          return {
            ok: false,
            error: { code: 'IPC_ERROR', message: error instanceof Error ? error.message : String(error) },
          };
        }
      },
    });
    const result = await setStatus({
      deviceId: 'studio',
      sessionIds: ['cc-local', 'busy', 'codex-local'],
      status: 'archived',
    });
    expect(result).toMatchObject({
      ok: false,
      errorCode: 'PRECONDITION_FAILED',
      changed: [{ sessionId: 'cc-local', status: 'archived' }],
      failedSessionId: 'busy',
      remainingSessionIds: ['codex-local'],
    });
    expect(
      h.sqlite!.prepare("SELECT id, status FROM sessions WHERE id IN ('cc-local', 'busy', 'codex-local') ORDER BY id").all(),
    ).toEqual([
      { id: 'busy', status: 'active' },
      { id: 'cc-local', status: 'archived' },
      { id: 'codex-local', status: 'active' },
    ]);
    expect(h.requestRecycle).not.toHaveBeenCalledWith('busy', expect.anything(), expect.anything());
    expect(h.runtimeCleanup).not.toHaveBeenCalledWith('busy');
  });
});
