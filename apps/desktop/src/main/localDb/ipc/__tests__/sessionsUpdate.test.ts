import { closeIdleDesktopSessionForMove } from '../sessionWorkingDirMove.desktop.js';
import { notifyGhostSessionEvent } from '../../../cindy-brain/index.js';
import { normalizeAutoTitle } from '@cindy/maker-shared/session-title';
import { createSessionAutoTitleCore } from '../../../maker-ipc/sessionAutoTitleCore.js';
import { maybeGenerateSessionTaskSummary, requestSessionRecap, setPinnedSectionCardMode } from '../../../sessionTaskSummary.js';
import { createSessionTaskSummaryCore } from '../../../sessionTaskSummaryCore.js';
import { configureUserDataDir } from '../../../userDataPath.js';
import { configureOwnerContext } from '../../../ownerContext.js';
import { _setStoreForTests, set as setWorktree } from '../../../worktree/worktreeStore.js';
import * as worktreeDirty from '../../../worktree/dirty.js';
import { queueSessionWorktreeRecycle } from '../../../worktree/recycleQueue.js';
import * as worktreeManager from '../../../worktree/WorktreeManager.js';
import { archiveQuietSilentTask } from '../../../scheduler-host/quietRunArchive.desktop.js';
import { registerMakerSessionCreateHandler } from '../../../maker-ipc/sessionCreateHandler';
import { MAKER_INVOKE } from '../../../maker-ipc/channels';
import { hasSendToSessionLock, withSendToSessionLock } from '../../../maker-ipc/sendToSessionLock';
import { openSession, setSessionOpeningModelAdmission, type SessionOpenBody } from '../../sessionOpening';
import { runSessionImportTransaction } from '../../worker/opHandlers/sessionImportTx';
import * as projectRoot from '../../../projectDirectoryRoot.js';
import { readCreateSessionOpts } from '../../../maker-ipc/sessionRequest.js';
import { projectForMakerSession, projectForUserTask, readNewTaskWorkspaceKind, projectForNewTask, resolveSessionProject } from '../../../mcp-integrations/projectManagementCore';
import { createUserSession } from '../createUserSession';
import type { CreateWorktreeReq, CreateWorktreeResp } from '../../../worktree/types';
import { WORKTREE_PROVISIONING_CHANNELS, type WorktreeProvisioningProgress } from '../../../../shared/worktreeProvisioning';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { mkdir, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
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
import { registerUnicodeLower } from '../../registerUnicodeLower';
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
const summarizeSession = vi.mocked(maybeGenerateSessionTaskSummary);

type SessionRouteLockMock = SessionRouteLock &
  MockInstance<(sessionId: string, task: () => Promise<unknown>) => Promise<unknown>>;

const h = vi.hoisted(() => ({
  db: null as ReturnType<typeof drizzle> | null,
  client: null as { drizzle: ReturnType<typeof drizzle> } | null,
  sqlite: null as InstanceType<typeof import('better-sqlite3')> | null,
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  projectWarn: vi.fn(),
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
  lastUserActionAt: 0,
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
  onAppSessionInvalidated: () => () => {},
  getDataOwnerLifetime: () => 1,
  getActiveAppSession: () => ({ mode: 'local', dataOwnerId: 'owner-a', generation: 1 }),
  getActiveDataOwnerPushStamp: () => ({ dataOwnerId: 'owner-a', ownerGeneration: 1 }),
  ownerScopedUserDataPath: (...parts: string[]) => path.join(h.userDataDir!, ...parts),
}));
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, realpath: vi.fn(fs.realpath) };
});
vi.mock('../../../logger', () => ({
  createLogger: (scope: string) => ({
    debug: vi.fn(), info: vi.fn(), warn: scope === 'mcp/projects' ? h.projectWarn : vi.fn(), error: vi.fn(),
  }),
}));
vi.mock('../../client/current', () => ({
  getCurrentDbClientSnapshot: () => h,
  getDbClient: () => h.client,
  tryGetDbClient: () => h.client,
  getCurrentDbClientUserId: () => 'test-user',
  isDbClientNotReadyError: () => false,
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
vi.mock('../../../sessionTaskSummary.js');
vi.mock('../../../maker-ipc/register.js', () => ({
  getHandoffProvisioningService: () => undefined,
  getSchedulerTargetLiveSession: () => undefined,
  getSessionLastUserActionAt: () => h.lastUserActionAt,
  hasPendingSchedulerTargetInput: () => false,
  isSchedulerTargetSessionBusy: () => false,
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
  whenTurnErrorPersisted: vi.fn(async () => undefined),
}));
vi.mock('../../../scheduler-host/index.desktop.js', () => ({ getScheduleStorageIfInitialized: () => null }));
vi.mock('../../../maker-ipc/schedule.js', () => ({ broadcastSchedulerChanged: vi.fn() }));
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
vi.mock('../../../maker-host/index.js', () => ({
  getMakerIfReady: h.getMakerIfReady,
  withRehydrateCloseSuppressed: h.withRehydrateCloseSuppressed,
}));
vi.mock('../../../turn-change-set/store.js', () => ({
  removeTurnChangeSetsForSession: vi.fn(async () => undefined),
}));
vi.mock('../../../cindy-brain/index.js');
vi.mock('../../../maker-host/session-context-budget-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../maker-host/session-context-budget-store.js')>();
  return { ...actual, writeSessionContextWindowBudget: vi.fn(actual.writeSessionContextWindowBudget) };
});

import { PendingCredentialSwitchService } from '../../../maker-ipc/pendingCredentialSwitch.js';
import { createTurnNotificationRegistry } from '../../../maker-ipc/turnNotificationState.js';
import { cleanupSessionRuntimeForTerminalStatus } from '../../sessionRuntimeCleanup.js';
import {
  createRetireScheduledBaseline,
  createSessionRuntimeCleanup,
  createSessionRuntimeProjection,
  createSessionRuntimeProjector,
  createUpdateScheduledPreference,
} from '../../../maker-ipc/sessionRuntimeProjection.js';
import type { ScheduledModelBaseline } from '../../../../shared/scheduledModelBaseline.js';
import { projectModelGroupSessionListBinding } from '../../../model-groups/sessionBindings.js';
import { readAgentSwitchSessionRow } from '../../../maker-ipc/agentSwitchDepsCore.js';
import { acceptSessionRuntimeMutation, clearSessionRuntimeControlState } from '../../../maker-ipc/sessionRuntimeControl.js';
import { tryBeginSessionWrite } from '../../../maker-ipc/clearSessionBoundary.js';
import { notifyAgentIslandSessionPatch } from '../../agentIslandSessionPatch';

import {
  applyAgentSwitchToSessionRow,
  getOverwritableAutoTitle,
  isUntitledSessionAwaitingAutoTitle,
  persistSessionTitleIfStillDraft,
  broadcastSessionPatched,
  clearSessionContextInDb,
  deleteBotProfileAndDetachSessionsInDb,
  patchSessionMetaInDb,
  promoteSideChatLeadInDb,
  renameSessionTitlesInDb,
  setOnUserSessionTitleWritten,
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
import { recordTaskArchiveRestores } from '../../../task-management/restoreObserver.js';
import { taskManagementStore } from '../../../task-management/store.js';
import { createTaskArchiveEngine } from '../../../task-management/engine.js';
import type { ArchiveCandidateRow } from '../../../task-management/eligibility.js';
import { assertTrustedAppRendererEvent } from '../../../security/trustedAppRenderer.js';
import { createRemoteSessionsCompleter, createRemoteSessionsStatusSetter } from '../../../mcp-integrations/sessionStatusRemote.js';
import { completeSessionsOnDesktop } from '../../completeSessions.desktop.js';
import { runDeviceLinkInvokeContext } from '../../../device-link/invoke-context.js';
import { TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE } from '../../archiveBusyGuard.js';
import * as sessionQueries from '../../sessionQueries';
import { getDbClient } from '../../client/current';
import { sessionToCamel, setSessionRuntimeProjector } from '../../mapper';
import { readSessionInboxFacts, readSessionInboxFactsBatch } from '../../sessionInboxFacts';
import { keepInboxCountedTasks, projectHostTaskActivity } from '../../../device-link/taskActivity';
import type { AgentIslandSessionSnapshot } from '../../../../shared/agentIsland';

const importSchema = readFileSync(new URL('../../../../../drizzle/0139_clammy_moira_mactaggert.sql', import.meta.url), 'utf8');

function createDb(): void {
  const sqlite = new Database(':memory:');
  registerUnicodeLower(sqlite);
  sqlite.exec(`
    CREATE TABLE bot_session_links(session_id TEXT, bot_id TEXT, role TEXT, route_key TEXT, archived_at INTEGER);
    CREATE TABLE bot_profiles(id TEXT, status TEXT, hidden_at INTEGER, canonical_session_id TEXT);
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
      last_turn_inbox_policy TEXT,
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
    CREATE TABLE orca_workers (id TEXT PRIMARY KEY, team_id TEXT, session_id TEXT,
      execution_device_id TEXT, remote_stop_confirmed_at INTEGER);
    CREATE TABLE recent_workdirs (
      path TEXT PRIMARY KEY NOT NULL,
      last_used_at INTEGER NOT NULL
    );
  `);
  sqlite.exec(importSchema);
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

async function invokePatchMeta(id: string, patch: Record<string, unknown>, ...options: unknown[]): Promise<unknown> {
  const handler = h.handlers.get('local-db:sessions:patch-meta');
  if (!handler) throw new Error('patch-meta handler not registered');
  return handler({}, id, patch, ...options);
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
  h.lastUserActionAt = 0;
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

it('makes a follow-up independently visible only when its worker exists', async () => {
  const db = h.sqlite!;
  Object.assign(h.client!, { tx: createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) }).tx });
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

it('does not promote a side-chat Lead when the Worker lease expires inside the route lock wait', async () => {
  h.sqlite!.exec(`
    UPDATE sessions SET source = 'side-chat', parent_session_id = 'cc-local' WHERE id = 'codex-local';
    INSERT INTO orca_teams VALUES ('team', 'codex-local', 'active');
    INSERT INTO orca_workers (id, team_id) VALUES ('worker', 'team');
  `);
  let current = true;
  setSessionRouteLockImplementation(async (_id, task) => {
    current = false;
    return task();
  });

  await expect(promoteSideChatLeadInDb('codex-local', 'team', 'worker', async () => {
    if (!current) throw Error('lease revoked');
  })).rejects.toThrow('lease revoked');
  const promoted = h.sqlite!.prepare("SELECT side_chat_promoted FROM sessions WHERE id = 'codex-local'").pluck().get();
  expect(promoted).toBe(0);
});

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
  const { backgroundTurnPredatesSessionClear } = await import('../../../messagePersistBroadcaster.desktop.js');
  vi.mocked(backgroundTurnPredatesSessionClear).mockReturnValueOnce(true);
  expect(await read()).toMatchObject({ runtimeLastRouteChange: null });
  h.sqlite!.prepare("UPDATE sessions SET cleared_at = 1500 WHERE id = 'codex-local'").run();
  expect(await read()).toMatchObject({ runtimeLastRouteChange: null });
});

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

describe('private topic pins', () => {
  beforeEach(() => {
    h.sqlite!.exec(`
      INSERT INTO bot_profiles(id, status, canonical_session_id) VALUES ('bot', 'active', 'bot-local');
      INSERT INTO bot_session_links(session_id, bot_id, role) VALUES ('bot-local', 'bot', 'canonical');
      INSERT INTO messages(id, client_id, session_id, role, content, created_at)
        VALUES ('root', 'anchor', 'bot-local', 'user', '"原消息"', 10);
      INSERT INTO sessions(id, source, created_at, updated_at, summary) VALUES ('topic', 'bot', 11, 12, '已有摘要');
      INSERT INTO bot_session_links(session_id, bot_id, role, route_key)
        VALUES ('topic', 'bot', 'thread', 'dm-thread:bot-local:anchor');
    `);
  });

  it.each(['local', 'device-link'])('uses the owner clock and preserves topic summaries and message order through %s', async route => {
    const update = route === 'local' ? invokeUpdate : (id: string, patch: Record<string, unknown>) => runDeviceLinkInvokeContext(
      { controllerDeviceId: 'peer', channel: 'local-db:sessions:patch-meta' },
      () => invokePatchMeta(id, patch),
    );
    const start = Date.now();
    const result = await update('topic', { pinnedAt: '2099-01-01T00:00:00.000Z' }) as { pinnedAt: string };
    expect(Date.parse(result.pinnedAt)).toBeGreaterThanOrEqual(start);
    expect(Date.parse(result.pinnedAt)).toBeLessThanOrEqual(Date.now());
    expect(result).toMatchObject({ summary: '已有摘要' });
    expect(h.tapWindowBroadcast).toHaveBeenCalledWith('local-db:sessions:patched', {
      sessionId: 'topic', patch: { pinnedAt: result.pinnedAt },
    });
    h.tapWindowBroadcast.mockClear();
    await expect(update('topic', { pinnedAt: '2000-01-01T00:00:00.000Z' }))
      .resolves.toMatchObject({ pinnedAt: result.pinnedAt });
    expect(h.tapWindowBroadcast).not.toHaveBeenCalled();
    await expect(update('topic', { pinnedAt: null })).resolves.toMatchObject({ pinnedAt: null, summary: '已有摘要' });
    expect(h.tapWindowBroadcast).toHaveBeenCalledWith('local-db:sessions:patched', {
      sessionId: 'topic', patch: { pinnedAt: null },
    });
    h.tapWindowBroadcast.mockClear();
    await update('topic', { pinnedAt: null });
    await vi.dynamicImportSettled();
    expect(h.tapWindowBroadcast).not.toHaveBeenCalled();
    expect(summarizeSession).not.toHaveBeenCalled();
    expect(h.sqlite!.prepare("SELECT updated_at, summary FROM sessions WHERE id = 'topic'").get())
      .toEqual({ updated_at: 12, summary: '已有摘要' });
  });

  it.each([
    "UPDATE sessions SET status = 'archived' WHERE id = 'topic'",
    "UPDATE sessions SET status = 'deleted' WHERE id = 'topic'",
    "UPDATE sessions SET status = 'archived' WHERE id = 'bot-local'",
    "UPDATE bot_profiles SET status = 'deleting'",
    "UPDATE bot_session_links SET archived_at = 20 WHERE session_id = 'topic'",
    "UPDATE sessions SET cleared_at = 10 WHERE id = 'bot-local'",
    "UPDATE messages SET rewind_at = 11 WHERE id = 'root'",
  ])('refuses to pin an unavailable topic after %s', async change => {
    h.sqlite!.exec(change);
    for (const update of [invokePatchMeta, invokeUpdate]) {
      await expect(update('topic', { pinnedAt: new Date().toISOString() })).rejects.toThrow('PRECONDITION_FAILED');
    }
    expect(h.sqlite!.prepare("SELECT pinned_at FROM sessions WHERE id = 'topic'").get()).toEqual({ pinned_at: null });
    expect(h.tapWindowBroadcast).not.toHaveBeenCalled();
  });

  it('leaves all 20 backfill slots for tasks on startup and when switching back to cards', async () => {
    const sqlite = h.sqlite!;
    const insert = sqlite.prepare('INSERT INTO sessions(id, source, created_at, updated_at, pinned_at) VALUES (?, ?, 1, 2, 3)');
    const link = sqlite.prepare("INSERT INTO bot_session_links(session_id, bot_id, role) VALUES (?, 'bot', ?)");
    for (let index = 0; index < 20; index++) {
      insert.run(`topic-${index}`, 'bot');
      link.run(`topic-${index}`, 'thread');
    }
    const tasks = Array.from({ length: 20 }, (_, index) => `task-${index}`);
    for (const id of tasks) insert.run(id, 'desktop');
    sqlite.exec(`
      UPDATE sessions SET pinned_at = 3 WHERE id = 'topic';
      INSERT INTO messages(id, client_id, session_id, role, content, created_at)
        SELECT id, id, id, 'user', '"检查任务"', 2 FROM sessions WHERE pinned_at IS NOT NULL;
    `);
    const requests: string[] = [];
    const publish = vi.fn();
    const summaries = createSessionTaskSummaryCore({
      captureScope: () => ({ client: getDbClient(), isCurrent: () => true, publish }),
      readAuxiliaryChain: () => ({ source: 'custom', snapshot: 'test' }),
      requestUtilityText: async (_prompt, request) => {
        requests.push(request.sessionId);
        return { ok: true, text: '任务摘要' };
      },
      agentSupportsOneShot: () => false,
      isAgentOneShotRouteDisabled: async () => false,
      oneShot: async () => { throw new Error('unexpected fallback'); },
    });
    const expectFullBackfill = async () => {
      requests.length = 0;
      publish.mockClear();
      summaries.setPinnedSectionCardMode(true);
      await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(20));
      expect([...requests].sort()).toEqual([...tasks].sort());
    };
    await expectFullBackfill();
    await summaries.maybeGenerate('topic', { force: true });
    expect(requests).toHaveLength(20);
    summaries.setPinnedSectionCardMode(false);
    await summaries.maybeGenerate('topic', { force: true });
    expect(sqlite.prepare("SELECT summary FROM sessions WHERE id = 'topic'").get()).toEqual({ summary: '已有摘要' });
    for (const id of tasks) await summaries.maybeGenerate(id, { force: true });
    await expectFullBackfill();
    summaries.setPinnedSectionCardMode(false);
    sqlite.exec("UPDATE sessions SET pinned_at = NULL WHERE id LIKE 'topic%'");
    for (const id of tasks) await summaries.maybeGenerate(id, { force: true });
    await expectFullBackfill();
    sqlite.exec("UPDATE sessions SET source = 'bot' WHERE id = 'task-0'");
    link.run('task-0', 'routine');
    await summaries.maybeGenerate('task-0', { force: true });
    expect(requests).toHaveLength(21);
    expect(requests.at(-1)).toBe('task-0');
  });
});

describe('local-db:sessions:update handler wiring', () => {
  it('drops the cached list count on every clear so rows removed by the clear trigger are recounted', async () => {
    const seed = h.sqlite!.prepare("UPDATE sessions SET list_preview = 'old', list_message_count = 4 WHERE id = ?");
    const read = h.sqlite!.prepare('SELECT cleared_at, list_preview, list_message_count FROM sessions WHERE id = ?');
    seed.run('codex-local');
    await updateSessionInDb('codex-local', { clearedAt: new Date(500).toISOString(), sdkSessionId: null });
    expect(read.get('codex-local')).toEqual({ cleared_at: 500, list_preview: null, list_message_count: null });
    seed.run('cc-local');
    await clearSessionContextInDb('cc-local', 700);
    expect(read.get('cc-local')).toEqual({ cleared_at: 700, list_preview: null, list_message_count: null });
  });

  it('blocks the renderer fallback clear during handover without changing the stored boundary', async () => {
    const release = tryBeginSessionWrite('codex-local', 'handover');
    const patch = { clearedAt: new Date(500).toISOString(), sdkSessionId: null };
    try {
      await expect(updateSessionInDb('codex-local', patch)).rejects.toThrow('COMPANION_HOME_CHANGING');
      expect(h.sqlite!.prepare("SELECT cleared_at FROM sessions WHERE id = 'codex-local'").pluck().get()).toBeNull();
    } finally { release?.(); }
    await updateSessionInDb('codex-local', patch);
    expect(h.sqlite!.prepare("SELECT cleared_at FROM sessions WHERE id = 'codex-local'").pluck().get()).toBe(500);
  });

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

  it.each([
    { account: 'current', expected: 'active' },
    { account: 'replaced', expected: 'archived' },
  ] as const)('records a checked restore only for the $account database client', async ({ account, expected }) => {
    const sqlite = h.sqlite!;
    sqlite.prepare("UPDATE sessions SET status = 'archived' WHERE id = ?").run('codex-local');
    const view = (preSend?: () => void) => createDrizzleProxy({
      send: async <R>(op: string, args?: unknown) => {
        const { sql, params } = args as { sql: string; params: unknown[] };
        preSend?.();
        const stmt = sqlite.prepare(sql);
        return (op === 'rawAll' ? stmt.raw().all(...params) : stmt.run(...params)) as R;
      },
    });
    const openClient = () => ({
      ...createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite, { schema }) }),
      drizzle: view(),
      drizzleWithPreSend: view,
    });
    h.client = openClient();
    h.userId = 'owner-a';
    setSessionRestoreObserver(async (ids, db) => {
      if (account === 'replaced') h.client = openClient();
      await recordTaskArchiveRestores(ids, db);
    });
    const beforeWrite = vi.fn();
    const restoring = restoreArchivedSessionForSend('codex-local', { routeLockHeld: true, beforeWrite });
    if (account === 'current') await restoring;
    else await expect(restoring).rejects.toThrow('PRECONDITION_FAILED');
    expect(beforeWrite).toHaveBeenCalled();
    expect(sqlite.prepare('SELECT status FROM sessions WHERE id = ?').get('codex-local')).toEqual({ status: expected });
    expect(Object.keys(taskManagementStore.restoredAt())).toEqual(account === 'current' ? ['codex-local'] : []);
  });

  it.each([invokeUpdate, invokePatchMeta])('deletes dependent side chats without deleting ordinary forks (%#)', async update => {
    h.sqlite!.exec(`CREATE TABLE shared_task_events (shared_task_id TEXT, session_id TEXT,
      revision INTEGER, kind TEXT, terminal INTEGER, snapshot TEXT, recorded_at INTEGER,
      PRIMARY KEY (shared_task_id, kind, revision))`);
    Object.assign(h.client!, { tx: async (name: string, args: unknown) => runDbTransaction(h.sqlite!, { name, args }) });
    h.sqlite!.prepare("UPDATE sessions SET parent_session_id = 'cc-local', source = 'side-chat' WHERE id = 'codex-local'").run();
    h.sqlite!.prepare("UPDATE sessions SET parent_session_id = 'cc-local' WHERE id = 'pi-local'").run();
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
    await vi.dynamicImportSettled();
    expect(notifyGhostSessionEvent).toHaveBeenCalledWith('archived', { sessionId: 'bot-used' });
    expect(notifyGhostSessionEvent).toHaveBeenCalledWith('archived', { sessionId: 'project-sched' });
    expect(getAttentionCount()).toBe(1);
  });

  it.each([
    ['local-db:sessions:update', (title: string) => invokeUpdate('codex-local', { title })],
    ['local-db:sessions:patch-meta', (title: string) => patchSessionMetaInDb('codex-local', { title })],
  ])('notifies plugins with did-session-updated after a title change via %s', async (_path, rename) => {
    await rename('Renamed');
    await vi.dynamicImportSettled();
    expect(notifyGhostSessionEvent).toHaveBeenCalledWith('updated', { sessionId: 'codex-local', changes: { title: 'Renamed' } });
  });

  describe('automatic titles copied from the first message', () => {
    const long = '0123456789ABCDEFGHIJ0123456789KLMNOPQRST tail';
    const longWord = 'a'.repeat(48);
    const opening = 'Celadon lighthouse seven and more words beyond forty';
    const pluginTitles = () => vi.mocked(notifyGhostSessionEvent).mock.calls
      .filter(([kind]) => kind === 'updated').map(([, data]) => data.changes?.title);
    const windowTitles = () => h.tapWindowBroadcast.mock.calls
      .filter(([channel]) => channel === 'local-db:sessions:patched')
      .map(([, payload]) => (payload as { patch: { title?: string } }).patch.title);
    const storedTitle = () => (h.sqlite!.prepare("SELECT title FROM sessions WHERE id = 'codex-local'").get() as { title: string }).title;
    const autoTitle = (generated: string | null) => createSessionAutoTitleCore({
      getDefaultDeps: () => ({
        resolveOverwritableTitle: getOverwritableAutoTitle,
        generateTitle: async () => generated,
        persistTitle: persistSessionTitleIfStillDraft,
      }),
      isUntitledSessionAwaitingAutoTitle,
    });
    beforeEach(() => {
      h.sqlite!.prepare("UPDATE sessions SET title = 'New Maker' WHERE id = 'codex-local'").run();
      vi.mocked(notifyGhostSessionEvent).mockClear();
      h.tapWindowBroadcast.mockClear();
    });

    const remoteRename = (title: string, ...options: unknown[]) => runDeviceLinkInvokeContext(
      { controllerDeviceId: 'peer', channel: 'local-db:sessions:patch-meta' },
      () => invokePatchMeta('codex-local', { title }, ...options),
    );

    it('withholds remote automatic titles before the first message is stored', async () => {
      const placeholder = opening.slice(0, 40).trimEnd();
      await remoteRename(placeholder, { titleRepeatsInput: true });
      await remoteRename('Reply: Celadon lighthouse', { titleRepeatsInput: true });
      await vi.dynamicImportSettled();
      expect(storedTitle()).toBe('Reply: Celadon lighthouse');
      expect(windowTitles()).toEqual([placeholder, 'Reply: Celadon lighthouse']);
      expect(pluginTitles()).toEqual([]);
    });

    it('recognizes a legacy remote automatic title from the stored opening message', async () => {
      h.sqlite!.prepare("INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES ('opening', 'opening', 'codex-local', 'user', ?, 1000)").run(opening);
      const placeholder = opening.slice(0, 40).trimEnd();
      await remoteRename(placeholder);
      await remoteRename('Reply: Celadon lighthouse');
      await remoteRename('Release notes');
      await remoteRename('Celadon lighthouse');
      await vi.dynamicImportSettled();
      expect(windowTitles()).toEqual([placeholder, 'Reply: Celadon lighthouse', 'Release notes', 'Celadon lighthouse']);
      expect(pluginTitles()).toEqual(['Release notes', 'Celadon lighthouse']);
    });

    it('reports a remote manual rename even when it repeats the stored opening message', async () => {
      h.sqlite!.prepare("INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES ('opening', 'opening', 'codex-local', 'user', ?, 1000)").run(opening);
      await remoteRename('Celadon lighthouse', { titleRepeatsInput: false });
      await vi.dynamicImportSettled();
      expect(storedTitle()).toBe('Celadon lighthouse');
      expect(pluginTitles()).toEqual(['Celadon lighthouse']);
    });

    it.each([
      { name: 'short text', text: 'Celadon lighthouse seven', isUserText: true },
      { name: 'long text', text: long, isUserText: true },
      { name: 'an attachment name', text: 'private-plan.pdf', isUserText: false },
    ])('shows $name in the app without sending it to plugins', async ({ text, isUserText }) => {
      await autoTitle(null).runSessionAutoTitle({ sessionId: 'codex-local', text, agentKind: 'codex', isUserText });
      await vi.dynamicImportSettled();
      expect(storedTitle()).toBe(text.slice(0, 40));
      expect(windowTitles()).toEqual([text.slice(0, 40)]);
      expect(pluginTitles()).toEqual([]);
    });

    it('sends only the generated title to plugins', async () => {
      await autoTitle('Release notes').runSessionAutoTitle({ sessionId: 'codex-local', text: long, agentKind: 'codex' });
      await vi.dynamicImportSettled();
      expect(windowTitles()).toEqual([long.slice(0, 40), 'Release notes']);
      expect(pluginTitles()).toEqual(['Release notes']);
    });

    it.each([
      { text: long, generated: '0123456789abcdefghij' },
      { text: 'Hello there', generated: 'Reply: Hello there' },
      { text: 'hi', generated: 'Shipping reply: Hi' },
      { text: 'fix', generated: 'Prefix (fix) cleanup' },
      { text: 'fix', generated: '登录fix记录' },
      { text: 'Login page fail', generated: 'Login page failure' },
      { text: '修复', generated: '登录修复记录' },
      { text: '1', generated: 'Option 1 selected' },
    ])('withholds the generated title $generated when it repeats the message', async ({ text, generated }) => {
      await autoTitle(generated).runSessionAutoTitle({ sessionId: 'codex-local', text, agentKind: 'codex' });
      await vi.dynamicImportSettled();
      expect(storedTitle()).toBe(generated);
      expect(windowTitles()).toEqual([text.slice(0, 40), generated]);
      expect(pluginTitles()).toEqual([]);
    });

    it.each([
      { text: 'hi', generated: 'Shipping checklist' },
      { text: 'fix', generated: 'Prefix cleanup' },
      { text: 'a', generated: 'Greeting and planning' },
    ])('sends $generated when $text only matches letters inside its words', async ({ text, generated }) => {
      await autoTitle(generated).runSessionAutoTitle({ sessionId: 'codex-local', text, agentKind: 'codex' });
      await vi.dynamicImportSettled();
      expect(storedTitle()).toBe(generated);
      expect(windowTitles()).toEqual([text, generated]);
      expect(pluginTitles()).toEqual([generated]);
    });

    it.each([
      ['local-db:sessions:update', (title: string) => invokeUpdate('codex-local', { title })],
      ['local-db:sessions:patch-meta', (title: string) => patchSessionMetaInDb('codex-local', { title })],
    ])('keeps a user name that repeats the placeholder when the generated title arrives late via %s', async (_path, rename) => {
      const generated = Promise.withResolvers<string>();
      const generating = Promise.withResolvers<void>();
      const core = createSessionAutoTitleCore({
        getDefaultDeps: () => ({
          resolveOverwritableTitle: getOverwritableAutoTitle,
          generateTitle: () => { generating.resolve(); return generated.promise; },
          persistTitle: persistSessionTitleIfStillDraft,
        }),
        isUntitledSessionAwaitingAutoTitle,
      });
      setOnUserSessionTitleWritten((id, owner) => core.markSessionManuallyRenamed(id, owner));
      try {
        const running = core.runSessionAutoTitle({ sessionId: 'codex-local', text: long, agentKind: 'codex' });
        await generating.promise;
        const placeholder = storedTitle();
        expect(placeholder).toBe(long.slice(0, 40));
        await rename(placeholder);
        generated.resolve('Release notes');
        await running;
        expect(storedTitle()).toBe(placeholder);
      } finally {
        setOnUserSessionTitleWritten(null);
      }
    });

    it.each([
      ['local-db:sessions:update', (patch: Record<string, unknown>) => invokeUpdate('codex-local', patch)],
      ['local-db:sessions:patch-meta', (patch: Record<string, unknown>) => invokePatchMeta('codex-local', patch)],
    ])('renames without moving the task in time via %s', async (_path, rename) => {
      h.sqlite!.prepare("UPDATE sessions SET updated_at = 1234 WHERE id = 'codex-local'").run();
      await rename({ title: 'Travel budget' });
      expect(h.sqlite!.prepare("SELECT title, updated_at AS updatedAt FROM sessions WHERE id = 'codex-local'").get())
        .toEqual({ title: 'Travel budget', updatedAt: 1234 });
    });

    it('withholds the formatted placeholder of a created task', async () => {
      await autoTitle('Release notes').refineCreatedTaskTitle('codex-local', long, {
        initialTitle: 'New Maker', format: topic => `Chat · ${topic}`,
      });
      await vi.dynamicImportSettled();
      expect(windowTitles()).toEqual([`Chat · ${long}`.slice(0, 40), 'Chat · Release notes']);
      expect(pluginTitles()).toEqual(['Chat · Release notes']);
    });

    it.each([
      { text: opening, generated: 'Reply: Celadon lighthouse seven' },
      { text: opening, generated: 'Reply:celadon lighthouse seven' },
      { text: opening, generated: '[Topic] Celadon lighthouse sev' },
      { text: opening, generated: 'Chat - Reply: “Celadon lighthouse…”' },
      { text: opening, generated: 'A longer label: Celadon lighthouse seven and more words' },
      { text: longWord, generated: normalizeAutoTitle(`Reply: ${longWord}`) },
      { text: longWord, generated: normalizeAutoTitle(`📌 Re: ${longWord.toUpperCase()}`) },
      { text: '登录失败，请排查原因并整理后续步骤', generated: '回复：登录失败' },
      { text: '登录失败，请排查原因并整理后续步骤', generated: '回复「登录失败，请排查」' },
    ])('withholds $generated as a labeled excerpt of the message opening', async ({ text, generated }) => {
      await autoTitle(generated).runSessionAutoTitle({ sessionId: 'codex-local', text, agentKind: 'codex' });
      await vi.dynamicImportSettled();
      expect(storedTitle()).toBe(normalizeAutoTitle(generated));
      expect(windowTitles()).toEqual([normalizeAutoTitle(text), normalizeAutoTitle(generated)]);
      expect(pluginTitles()).toEqual([]);
    });

    it.each([
      { text: opening, generated: 'Reply: Coastal beacon plan' },
      { text: 'Login page fails after update', generated: 'Bug: Login failure triage' },
      { text: 'Fix login redirect loop', generated: 'How to fix login redirect' },
      { text: 'About the launch plan', generated: 'Grade: A' },
      { text: longWord, generated: 'Review of the launch checklist: Grade: A' },
      { text: longWord, generated: `Reply: ${'a'.repeat(32)}b` },
      { text: 'CustomerNotificationPreferenceTests', generated: '📌 Notes: CustomerNotificationPreference' },
      { text: 'up next we plan the launch', generated: 'Launch follow-up' },
      { text: '登录失败，请排查原因', generated: '排查：账号登录异常' },
    ])('sends $generated when it is not a labeled excerpt of $text', async ({ text, generated }) => {
      await autoTitle(generated).runSessionAutoTitle({ sessionId: 'codex-local', text, agentKind: 'codex' });
      await vi.dynamicImportSettled();
      expect(storedTitle()).toBe(generated);
      expect(pluginTitles()).toEqual([generated]);
    });

    it.each([
      { topic: 'Celadon lighthouse seven', naming: { format: (topic: string) => `Chat · ${topic} · Team` }, title: 'Chat · Celadon lighthouse seven · Team' },
      { topic: 'Re: Celadon lighthouse', naming: { compose: async (topic: string) => `${topic} (Team)` }, title: 'Re: Celadon lighthouse (Team)' },
      { topic: 'Celadon lighthouse seven overview', naming: { compose: async (topic: string) => `Chat · ${topic}`.slice(0, 31) }, title: 'Chat · Celadon lighthouse seven' },
    ])('withholds the wrapped excerpt $title of a created task', async ({ topic, naming, title }) => {
      await autoTitle(topic).refineCreatedTaskTitle('codex-local', opening, { initialTitle: 'New Maker', ...naming });
      await vi.dynamicImportSettled();
      expect(storedTitle()).toBe(title);
      expect(windowTitles().at(-1)).toBe(title);
      expect(pluginTitles()).toEqual([]);
    });

    it.each([
      { text: opening, topic: 'Release notes' },
      { text: 'hi', topic: 'Shipping checklist' },
      { text: 'fix', topic: 'Prefix cleanup' },
    ])('sends the composed title of $topic for $text', async ({ text, topic }) => {
      await autoTitle(topic).refineCreatedTaskTitle('codex-local', text, {
        initialTitle: 'New Maker', compose: async value => `Chat · ${value} · Team`,
      });
      await vi.dynamicImportSettled();
      expect(pluginTitles()).toEqual([`Chat · ${topic} · Team`]);
    });

    it('still reports a manual rename to a labeled excerpt', async () => {
      await autoTitle('Reply: Celadon lighthouse seven').runSessionAutoTitle({ sessionId: 'codex-local', text: opening, agentKind: 'codex' });
      await patchSessionMetaInDb('codex-local', { title: 'Reply: Celadon lighthouse' });
      await vi.dynamicImportSettled();
      expect(pluginTitles()).toEqual(['Reply: Celadon lighthouse']);
    });

    it('still reports a manual rename to the same words', async () => {
      await autoTitle(null).runSessionAutoTitle({ sessionId: 'codex-local', text: 'Hello there', agentKind: 'codex' });
      await patchSessionMetaInDb('codex-local', { title: 'Hello there' });
      await vi.dynamicImportSettled();
      expect(pluginTitles()).toEqual(['Hello there']);
    });
  });

  it('does not notify plugins of a title change after its owner is retired', async () => {
    h.captureOwnerScope = true;
    const { captureDataOwnerBroadcastScope } = await import('../../../device-link/broadcast-tap.js');
    const scope = captureDataOwnerBroadcastScope();
    broadcastSessionPatched('codex-local', { title: 'Renamed' }, scope);
    h.ownerGeneration += 1;
    await vi.dynamicImportSettled();
    expect(notifyGhostSessionEvent).not.toHaveBeenCalledWith('updated', expect.anything());
  });

  it('keeps plugins unaware of patches that leave the title alone', async () => {
    await patchSessionMetaInDb('codex-local', { pinnedAt: new Date().toISOString() });
    broadcastSessionPatched('codex-local', { contextTokens: 10 });
    await vi.dynamicImportSettled();
    expect(notifyGhostSessionEvent).not.toHaveBeenCalledWith('updated', expect.anything());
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

  it.each(['office', 'share:alex'])('keeps the alignment destination on %s in local renderer pushes only', (agentDeviceId) => {
    const send = vi.fn();
    h.windows = [{ trusted: true, isDestroyed: vi.fn(() => false), webContents: { send } }];
    const binding = { selection: { type: 'route', id: 'r-main' }, routeName: 'Work Main', autoSwitch: true };
    const patch = { modelGroupBinding: { ...binding, alignmentTarget: {
      agentKind: 'codex', providerId: 'openai', model: 'gpt-5.5', agentDeviceId,
    } } };
    broadcastSessionPatched('codex-local', patch);
    expect(send).toHaveBeenCalledWith('local-db:sessions:patched', { sessionId: 'codex-local', patch });
    expect(h.tapWindowBroadcast).toHaveBeenCalledWith('local-db:sessions:patched', {
      sessionId: 'codex-local', patch: { modelGroupBinding: binding },
    });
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
    const closeSession = vi.fn(async () => undefined);
    h.getMakerIfReady.mockReturnValue({ isSessionAlive: () => alive, closeSession });

    await resumeDeletedPiSubagentCleanup();
    await vi.waitFor(
      () => {
        expect(closeSession.mock.calls.length).toBeGreaterThanOrEqual(2);
      },
      { timeout: 5_000 },
    );
    expect(closeSession).toHaveBeenCalledWith('codex-local');
    expect(h.stopAndRemovePiSubagentRuns).not.toHaveBeenCalled();
    expect(existsSync(runRoot)).toBe(true);

    alive = false;
    await vi.waitFor(
      () => {
        expect(h.stopAndRemovePiSubagentRuns).toHaveBeenCalledWith(runRoot);
      },
      { timeout: 5_000 },
    );
  }, 20_000);

  it('leaves no runner behind when a launch races the scan of a deleted task', async () => {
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
      closeSession: vi.fn(async () => {
        await mkdir(spawnedRunDir, { recursive: true });
        alive = false;
      }),
    });
    h.stopAndRemovePiSubagentRuns.mockImplementation(async (root: string) => {
      const entries = await readdir(root).catch(() => [] as string[]);
      await rm(root, { recursive: true, force: true });
      if (entries.length === 0 && alive) await mkdir(spawnedRunDir, { recursive: true });
      return true;
    });

    await resumeDeletedPiSubagentCleanup();
    await vi.waitFor(() => {
      expect(h.stopAndRemovePiSubagentRuns).toHaveBeenCalled();
    });

    await h.stopAndRemovePiSubagentRuns.mock.results[0]!.value;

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
    h.sqlite!.prepare("UPDATE sessions SET status = 'archived', last_turn_inbox_policy = 'silent' WHERE id = ?").run('codex-local');
    h.routeLock.mockClear();
    await restoreArchivedSessionForSend('codex-local', { routeLockHeld });
    expect(h.sqlite!.prepare('SELECT status, last_turn_inbox_policy FROM sessions WHERE id = ?').get('codex-local'))
      .toEqual({ status: 'active', last_turn_inbox_policy: null });
    expect(h.routeLock).toHaveBeenCalledTimes(routeLockHeld ? 0 : 1);
    expect(h.tapWindowBroadcast).toHaveBeenCalledWith('local-db:sessions:patched', expect.objectContaining({
      sessionId: 'codex-local',
      patch: { status: 'active', archivedAt: null, snoozedUntil: null, snoozedAt: null, lastTurnInboxPolicy: null },
    }));
  });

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
    await expect(invokeUpdate('cc-local', { contextWindowBudget: 999 })).rejects.toThrow(
      /contextWindowBudget must be null or an integer/,
    );
    await expect(invokeUpdate('cc-local', { contextWindowBudget: 300_000.5 })).rejects.toThrow(
      /contextWindowBudget must be null or an integer/,
    );
    await expect(invokeUpdate('cc-local', { contextWindowBudget: 100_000_001 })).rejects.toThrow(
      /contextWindowBudget must be null or an integer/,
    );
    const rowBefore = JSON.stringify(h.sqlite!.prepare('SELECT * FROM sessions WHERE id = ?').get('cc-local'));
    await expect(invokeUpdate('cc-local', { contextWindowBudget: '300000' })).rejects.toThrow(
      /^\[INVALID_PARAMS\] contextWindowBudget must be null or an integer within \[/,
    );
    expect(JSON.stringify(h.sqlite!.prepare('SELECT * FROM sessions WHERE id = ?').get('cc-local'))).toBe(rowBefore);
    expect(isSessionContextWindowBudgetCustomized('cc-local')).toBe(false);
    expect(h.tapWindowBroadcast).not.toHaveBeenCalled();
  });

  it('persists null and an in-range task context window budget', async () => {
    await invokeUpdate('cc-local', { contextWindowBudget: 300_000 });
    expect(readSessionContextWindowBudget('cc-local')).toBe(300_000);
    expect(isSessionContextWindowBudgetCustomized('cc-local')).toBe(true);

    await invokeUpdate('cc-local', { contextWindowBudget: null });
    expect(readSessionContextWindowBudget('cc-local')).toBeNull();
    expect(isSessionContextWindowBudgetCustomized('cc-local')).toBe(false);
  });

  it('keeps the row update when the budget store refuses to write', async () => {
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
    vi.mocked(writeSessionContextWindowBudget).mockImplementationOnce(() => {
      throw new Error('session context budget settings file is unreadable');
    });
    await expect(invokeUpdate('cc-local', { contextWindowBudget: 300_000 })).rejects.toThrow(
      /unreadable/,
    );
    expect(readSessionContextWindowBudget('cc-local')).toBeNull();
  });

  it('does not mirror a remote budget into the next account after an owner change', async () => {
    h.captureOwnerScope = true;
    h.ownerCurrent = false;
    await persistSessionFields('pi-local', { contextWindowBudget: 300_000 });
    expect(readSessionContextWindowBudget('pi-local')).toBeNull();
  });

  it('does not write the context window budget into the next account after an owner change', async () => {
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
      fastMode: 'ultrafast',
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
      fastMode: 'ultrafast',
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

  it.each([['routine', 'routine:daily'], ['group', 'group:room:thread:root'], ['group', 'group:room:personal-digest']])('archives, restores and deletes listed %s tasks', async (role, routeKey) => {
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
      patch: { status: 'active', archivedAt: null, snoozedUntil: null, snoozedAt: null, lastTurnInboxPolicy: null },
    });
    expect(h.compactSessionToolResultsBestEffort).not.toHaveBeenCalled();
  });

  it('announces the cleared silent turn policy when unarchiving locally', async () => {
    h.sqlite!.prepare("UPDATE sessions SET status = 'archived', archived_at = 1700000000000, last_turn_inbox_policy = 'silent' WHERE id = ?").run('codex-local');

    await invokeUpdate('codex-local', { status: 'active' });
    await vi.dynamicImportSettled();

    expect(h.sqlite!.prepare('SELECT status, last_turn_inbox_policy AS policy FROM sessions WHERE id = ?').get('codex-local'))
      .toEqual({ status: 'active', policy: null });
    expect(h.tapWindowBroadcast).toHaveBeenCalledWith('local-db:sessions:patched', {
      sessionId: 'codex-local',
      patch: { status: 'active', archivedAt: null, snoozedUntil: null, snoozedAt: null, lastTurnInboxPolicy: null },
    });
  });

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

  it.each([invokeUpdate, invokePatchMeta])('returns a handled task to pending without unarchiving or clearing a newer completion through %o', async invoke => {
    h.sqlite!.prepare('UPDATE sessions SET inbox_handled_at = 4 WHERE id = ?').run('codex-local');
    const reopen = (time: number) => invoke('codex-local', { inboxHandled: { reopen: new Date(time).toISOString() } });
    await expect(reopen(3)).rejects.toThrow('[PRECONDITION_FAILED]');
    await reopen(4);
    expect(h.sqlite!.prepare('SELECT status, inbox_handled_at AS handled FROM sessions WHERE id = ?').get('codex-local'))
      .toEqual({ status: 'active', handled: null });
  });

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

  it('completes a pinned task on the account device and dismisses its persisted error', async () => {
    const sessionId = 'codex-local';
    h.captureOwnerScope = true;
    h.sqlite!.exec('CREATE TABLE schedules (status TEXT, target_session_id TEXT); ALTER TABLE messages ADD COLUMN agent_kind TEXT');
    registerSessionIpc(undefined, { completeInbox: id => completeSessionsOnDesktop([id], () => false) });
    h.sqlite!.prepare('UPDATE sessions SET pinned_at = ? WHERE id = ?').run(1, sessionId);
    h.sqlite!.prepare('INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('error-message', 'error-client', sessionId, 'error', JSON.stringify({ message: 'test error' }), Date.now());
    await expect(invokePatchMeta(sessionId, { completeInbox: true })).rejects.toThrow('[PERMISSION_DENIED]');
    const complete = createRemoteSessionsCompleter({ captureAccess: () => () => {}, invoke: async (deviceId, channel, args) => ({
      ok: true,
      result: await runDeviceLinkInvokeContext({ controllerDeviceId: deviceId, channel }, () =>
        invokePatchMeta(args[0] as string, args[1] as Record<string, unknown>)),
    }) });

    const result = await complete('studio', [sessionId]);
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, changed: [{ sessionId, mode: 'handled' }] });
    expect(h.sqlite!.prepare('SELECT status, inbox_handled_at IS NOT NULL AS handled FROM sessions WHERE id = ?').get(sessionId))
      .toEqual({ status: 'active', handled: 1 });
    expect(h.sqlite!.prepare("SELECT json_extract(content, '$.dismissed') AS dismissed FROM messages WHERE id = ?").get('error-message'))
      .toEqual({ dismissed: 1 });
  });

  it('reports the exact rejected task and all unexecuted tasks after batch preflight fails', async () => {
    h.sqlite!.exec('CREATE TABLE schedules (status TEXT, target_session_id TEXT)');
    expect(await completeSessionsOnDesktop(['codex-local', 'missing-task', 'cc-local'], () => false)).toMatchObject({
      ok: false,
      errorCode: 'NOT_FOUND',
      failedSessionId: 'missing-task',
      remainingSessionIds: ['codex-local', 'cc-local'],
      changed: [],
    });
    expect(h.sqlite!.prepare('SELECT status FROM sessions WHERE id IN (?, ?) ORDER BY id').all('cc-local', 'codex-local'))
      .toEqual([{ status: 'active' }, { status: 'active' }]);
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
    const statusPatches = h.tapWindowBroadcast.mock.calls
      .filter(([channel]) => channel === 'local-db:sessions:patched')
      .map(([, payload]) => (payload as { patch: { status?: string } }).patch.status);
    expect(statusPatches).toEqual(['deleted']);
  });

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

  it('pins the current IM task without reentering its lease or moving an existing pin', async () => {
    const first = '2026-08-03T04:08:26.000Z';
    h.routeLock.mockImplementation(async () => { throw new Error('reentered IM route lock'); });
    await invokePatchMeta('codex-local', { pinnedAt: first });
    await vi.dynamicImportSettled();
    h.tapWindowBroadcast.mockClear();
    summarizeSession.mockClear();
    await expect(invokePatchMeta('codex-local', { pinnedAt: '2026-08-04T00:00:00.000Z' }))
      .resolves.toMatchObject({ pinnedAt: first });
    await vi.dynamicImportSettled();
    expect(h.tapWindowBroadcast).not.toHaveBeenCalled();
    expect(summarizeSession).not.toHaveBeenCalled();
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
    expect(summarizeSession).toHaveBeenCalledWith('codex-local', { force: true });

    h.tapWindowBroadcast.mockClear();
    summarizeSession.mockClear();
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
    expect(summarizeSession).not.toHaveBeenCalled();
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
    expect(summarizeSession).not.toHaveBeenCalled();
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

    await invokeUpdate('cc-local', { workingDir: to });

    expect(h.sqlite!.prepare('SELECT working_dir FROM sessions WHERE id = ?').get('cc-local'))
      .toEqual({ working_dir: to.replace(/\\/g, '/') });
  });

  it('refuses clearing the working directory of a worktree session', async () => {
    const worktreeDir = path.join(h.userDataDir!, '.cindy-worktrees', 'steady-goodall');
    h.sqlite!.prepare('UPDATE sessions SET working_dir = ? WHERE id = ?').run(worktreeDir, 'cc-local');

    await expect(invokeUpdate('cc-local', { workingDir: null }))
      .rejects.toThrow(/cannot be moved outside its worktree/i);
    await expect(invokeUpdate('cc-local', { workingDir: '  ' }))
      .rejects.toThrow(/cannot be moved outside its worktree/i);
    expect(h.sqlite!.prepare('SELECT working_dir FROM sessions WHERE id = ?').get('cc-local'))
      .toEqual({ working_dir: worktreeDir });

    await invokeUpdate('codex-local', { workingDir: null });
    expect(h.sqlite!.prepare('SELECT working_dir FROM sessions WHERE id = ?').get('codex-local'))
      .toEqual({ working_dir: null });
  });

  it('refuses further moves for a session still bound to a worktree after an earlier half-move', async () => {
    const worktreeDir = path.join(h.userDataDir!, '.cindy-worktrees', 'steady-goodall');
    h.sqlite!.prepare('UPDATE sessions SET working_dir = ?, worktree_path = ? WHERE id = ?')
      .run('/other/project', worktreeDir, 'cc-local');
    setSessionWorktreeBindingLookup((sessionId) => (sessionId === 'cc-local' ? worktreeDir : null));

    await expect(invokeUpdate('cc-local', { workingDir: '/another/project' }))
      .rejects.toThrow(/cannot be moved outside its worktree/i);
    expect(h.sqlite!.prepare('SELECT working_dir FROM sessions WHERE id = ?').get('cc-local'))
      .toEqual({ working_dir: '/other/project' });

    await invokeUpdate('cc-local', { workingDir: worktreeDir });
    expect(h.sqlite!.prepare('SELECT working_dir FROM sessions WHERE id = ?').get('cc-local'))
      .toEqual({ working_dir: worktreeDir.replace(/\\/g, '/') });
  });

  it('allows moving a session whose worktree was already recycled', async () => {
    const worktreeDir = path.join(h.userDataDir!, '.cindy-worktrees', 'recycled-name');
    h.sqlite!.prepare('UPDATE sessions SET working_dir = ?, worktree_path = ? WHERE id = ?')
      .run(worktreeDir, worktreeDir, 'cc-local');
    setSessionWorktreeBindingLookup(() => null);

    await invokeUpdate('cc-local', { workingDir: '/another/project' });

    expect(h.sqlite!.prepare('SELECT working_dir FROM sessions WHERE id = ?').get('cc-local'))
      .toEqual({ working_dir: '/another/project' });
  });

  it('does not treat a recycled worktree snapshot as a live binding', async () => {
    const worktreeDir = path.join(h.userDataDir!, '.cindy-worktrees', 'recycled-name');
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

    const rejected = await updateSessionInDb('codex-local', { workingDir: '/new/dir' })
      .then(() => null, (err: unknown) => err);
    expect(rejected).toBeInstanceOf(Error);
    expect(rejected).toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect((rejected as Error).message).toMatch(/worktree handoff is required/i);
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
    expect(setPinnedSectionCardMode).toHaveBeenCalledWith(true);
  });

  it('非 boolean 走 INVALID_PARAMS,不改摘要开关', async () => {
    await expect(invokeSetPinnedCardSummaries({}, 'yes')).rejects.toThrow(/INVALID_PARAMS/);
    expect(assertTrustedAppRendererEvent).toHaveBeenCalledTimes(1);
    expect(setPinnedSectionCardMode).not.toHaveBeenCalled();
  });

  it('sender 守卫失败时不加载摘要模块', async () => {
    vi.mocked(assertTrustedAppRendererEvent).mockImplementationOnce(() => {
      throw new Error('UNTRUSTED_RENDERER');
    });
    await expect(invokeSetPinnedCardSummaries({}, true)).rejects.toThrow('UNTRUSTED_RENDERER');
    expect(setPinnedSectionCardMode).not.toHaveBeenCalled();
  });
});

describe('maker:session-recap', () => {
  const invoke = async (body: unknown) => h.handlers.get('maker:session-recap')!({}, body);

  it('checks the sender and passes a valid request on', async () => {
    vi.mocked(requestSessionRecap).mockResolvedValueOnce({ recap: { revision: 'm1', text: 'Done.' } });
    await expect(invoke({ sessionId: 's', mode: 'generate' })).resolves.toEqual({ recap: { revision: 'm1', text: 'Done.' } });
    expect(assertTrustedAppRendererEvent).toHaveBeenCalledTimes(1);
    expect(requestSessionRecap).toHaveBeenCalledWith({ sessionId: 's', mode: 'generate' });
  });

  it('rejects malformed requests and untrusted senders', async () => {
    vi.mocked(requestSessionRecap).mockClear();
    await expect(invoke({ sessionId: 's', mode: 'dismiss' })).rejects.toThrow(/INVALID_PARAMS/);
    vi.mocked(assertTrustedAppRendererEvent).mockImplementationOnce(() => { throw new Error('UNTRUSTED_RENDERER'); });
    await expect(invoke({ sessionId: 's', mode: 'cached' })).rejects.toThrow('UNTRUSTED_RENDERER');
    expect(requestSessionRecap).not.toHaveBeenCalled();
  });
});

it.each([
  { source: 'codex', alias: false },
  { source: 'cursor', alias: false },
  { source: 'codex', alias: true },
  { source: 'cursor', alias: true },
])('keeps new tasks with the exact $source import after a list refresh (alias=$alias)', async ({ source, alias }) => {
  const db = h.sqlite!;
  const parent = normalizeWorkingDirForStorage(realpathSync(h.userDataDir!))!;
  const target = parent + '/example';
  await mkdir(target);
  const workingDir = alias ? parent + '/linked' : target;
  if (alias) await symlink(target, workingDir, process.platform === 'win32' ? 'junction' : 'dir');
  await writeFile(target + '/notes.txt', 'original');
  const session = {
    id: 'history', title: 'History', workingDir, workspaceKind: 'project', agentKind: 'codex',
    model: 'fixture', createdAt: 1, updatedAt: 2, userSendAt: 2,
  };
  runSessionImportTransaction(db, {
    action: 'begin', now: 3, session,
    record: { source, sourceSessionId: 'old', originalCwd: workingDir, mode: source === 'codex' ? 'native' : 'handoff' },
  });
  db.prepare('INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, 1)')
    .run('old-message', 'old-client', session.id, 'user', 'keep this history');
  runSessionImportTransaction(db, { action: 'commit', sessionId: session.id, now: 4, unhide: true, status: 'ready' });
  if (source === 'cursor') db.prepare('INSERT INTO recent_workdirs VALUES (?, 1)').run(parent);
  const before = db.prepare('SELECT * FROM sessions WHERE id = ?').get(session.id);
  expect(await readNewTaskWorkspaceKind(workingDir)).toBe('project');
  const task = { workingDir, workspaceKind: 'project', model: 'fixture', agentKind: 'codex' };
  for (const id of ['first', 'second']) {
    await invokeCreate({ ...task, id });
    expect(db.prepare('SELECT workspace_kind, project_dir, working_dir FROM sessions WHERE id = ?').get(id))
      .toEqual({ workspace_kind: 'project', project_dir: workingDir, working_dir: workingDir });
  }
  const refreshed = await h.handlers.get('local-db:sessions:list')!({}, 20, 'active');
  expect(refreshed).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: 'history', workingDir, workspaceKind: 'project' }),
    ...['first', 'second'].map(id =>
      expect.objectContaining({ id, workingDir, projectDir: workingDir, workspaceKind: 'project' })),
  ]));
  expect(await projectForNewTask(workingDir)).toMatchObject({ projectDir: source === 'cursor' ? parent : null });
  expect(await resolveSessionProject({ callerSessionId: 'first' })).toEqual({ ok: true, projectDir: workingDir });
  expect(await resolveSessionProject({ callerSessionId: 'first', projectDir: workingDir }))
    .toMatchObject({ ok: false, errorCode: 'NOT_FOUND' });
  expect(await resolveSessionProject({ callerSessionId: 'first', projectDir: null }))
    .toEqual({ ok: true, projectDir: null });
  expect(db.prepare('SELECT path FROM recent_workdirs WHERE path = ?').get(workingDir)).toBeUndefined();
  const saved = path.join(parent, 'saved.sqlite');
  await db.backup(saved);
  const reopened = new Database(saved, { readonly: true });
  try {
    expect(reopened.prepare('SELECT * FROM sessions WHERE id = ?').get(session.id)).toEqual(before);
    expect(reopened.prepare('SELECT content FROM messages WHERE session_id = ?').all(session.id))
      .toEqual([{ content: 'keep this history' }]);
    expect(reopened.prepare('SELECT project_dir FROM sessions WHERE id = ?').get('first')).toEqual({ project_dir: workingDir });
  } finally {
    reopened.close();
  }
  expect(await readFile(workingDir + '/notes.txt', 'utf8')).toBe('original');
  await invokeCreate({ ...task, id: 'temporary', workspaceKind: 'dialogue' });
  expect(db.prepare('SELECT workspace_kind, project_dir FROM sessions WHERE id = ?').get('temporary'))
    .toEqual({ workspace_kind: 'dialogue', project_dir: null });
});

it.each(['logical', 'physical'])('excludes a managed worktree in the %s path of an imported alias', async side => {
  const db = h.sqlite!;
  const root = realpathSync(h.userDataDir!);
  const managed = path.join(root, '.cindy-worktrees', 'task');
  const ordinary = path.join(root, 'example');
  const target = side === 'physical' ? managed : ordinary;
  const link = side === 'logical' ? managed : ordinary;
  await mkdir(target, { recursive: true });
  await mkdir(path.dirname(link), { recursive: true });
  await symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  const workingDir = normalizeWorkingDirForStorage(link)!;
  db.prepare("UPDATE sessions SET working_dir = ?, workspace_kind = 'project' WHERE id = 'codex-local'").run(workingDir);
  runSessionImportTransaction(db, { action: 'adopt', sessionId: 'codex-local', source: 'codex', sourceSessionId: 'legacy', now: 1 });
  expect(await readNewTaskWorkspaceKind(workingDir)).toBe('dialogue');
});

it('keeps a new local task in an existing visible project folder that is not registered', async () => {
  const db = h.sqlite!;
  const root = normalizeWorkingDirForStorage(realpathSync(h.userDataDir!))!;
  const projectDir = `${root}/existing-project`;
  const fallbackDir = `${root}/legacy-project`;
  const slashDir = `${root}/slash-project`;
  const promotedSideChatDir = `${root}/promoted-side-chat-project`;
  const plainDir = `${root}/plain-folder`;
  await mkdir(projectDir);
  await mkdir(fallbackDir);
  await mkdir(slashDir);
  await mkdir(promotedSideChatDir);
  await mkdir(plainDir);
  db.prepare(`
    INSERT INTO sessions (id, working_dir, project_dir, agent_kind, workspace_kind, created_at, updated_at)
    VALUES (?, ?, ?, 'codex', 'project', 1, 1)
  `).run('existing-project-task', projectDir, projectDir);
  db.prepare(`
    INSERT INTO sessions (id, working_dir, project_dir, agent_kind, workspace_kind, created_at, updated_at)
    VALUES (?, ?, NULL, 'codex', 'project', 1, 1)
  `).run('legacy-project-task', fallbackDir);
  db.prepare(`
    INSERT INTO sessions (id, working_dir, project_dir, agent_kind, workspace_kind, created_at, updated_at)
    VALUES (?, ?, ?, 'codex', 'project', 1, 1)
  `).run('slash-project-task', `${slashDir}/`, `${slashDir}/`);
  db.prepare(`
    INSERT INTO sessions (id, working_dir, project_dir, agent_kind, workspace_kind, source, side_chat_promoted, created_at, updated_at)
    VALUES (?, ?, ?, 'codex', 'project', 'side-chat', 1, 1, 1)
  `).run('promoted-side-chat-task', promotedSideChatDir, promotedSideChatDir);
  expect(db.prepare('SELECT path FROM recent_workdirs').all()).toEqual([]);
  expect(await h.handlers.get('local-db:sessions:list')!({}, 20, 'active')).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: 'promoted-side-chat-task', projectDir: promotedSideChatDir })]),
  );
  expect(await readNewTaskWorkspaceKind(projectDir)).toBe('project');
  expect(await readNewTaskWorkspaceKind(fallbackDir)).toBe('project');
  expect(await readNewTaskWorkspaceKind(`${slashDir}/`)).toBe('project');
  expect(await readNewTaskWorkspaceKind(promotedSideChatDir)).toBe('project');
  const prepareSpy = vi.spyOn(db, 'prepare');
  expect(await readNewTaskWorkspaceKind(plainDir)).toBe('dialogue');
  const fallbackQueries = prepareSpy.mock.calls
    .map(([query]) => query)
    .filter((query) => query.includes('session_imports'));
  prepareSpy.mockRestore();
  expect(fallbackQueries).toHaveLength(2);
  for (const query of fallbackQueries) {
    const normalized = query.toLowerCase();
    expect(normalized).toMatch(/^select "sessions"\."id" from /);
    expect(normalized).toContain('limit');
    expect(normalized).toMatch(/working_dir|project_dir/);
  }
  await expect(invokeCreate({
    id: 'from-existing-project', workingDir: projectDir, workspaceKind: 'project', agentKind: 'codex', model: 'fixture',
  })).resolves.toMatchObject({ workspaceKind: 'project', workingDir: projectDir, projectDir });
  await expect(invokeCreate({
    id: 'from-legacy-project', workingDir: fallbackDir, workspaceKind: 'project', agentKind: 'codex', model: 'fixture',
  })).resolves.toMatchObject({ workspaceKind: 'project', workingDir: fallbackDir, projectDir: fallbackDir });
  await expect(invokeCreate({
    id: 'from-slash-project', workingDir: `${slashDir}/`, workspaceKind: 'project', agentKind: 'codex', model: 'fixture',
  })).resolves.toMatchObject({ workspaceKind: 'project', workingDir: slashDir, projectDir: slashDir });
  await expect(invokeCreate({
    id: 'from-promoted-side-chat', workingDir: promotedSideChatDir, workspaceKind: 'project', agentKind: 'codex', model: 'fixture',
  })).resolves.toMatchObject({ workspaceKind: 'project', workingDir: promotedSideChatDir, projectDir: promotedSideChatDir });
  await expect(invokeCreate({
    id: 'from-plain-folder', workingDir: plainDir, workspaceKind: 'project', agentKind: 'codex', model: 'fixture',
  })).resolves.toMatchObject({ workspaceKind: 'dialogue', projectDir: null });
  expect(await projectForNewTask(projectDir)).toEqual({ workspaceKind: 'dialogue', projectDir: null });
  expect(await resolveSessionProject({ callerSessionId: 'from-existing-project' })).toEqual({ ok: true, projectDir });
  expect(await resolveSessionProject({ callerSessionId: 'legacy-project-task' })).toEqual({ ok: true, projectDir: fallbackDir });
  expect(await resolveSessionProject({ callerSessionId: 'from-legacy-project' })).toEqual({ ok: true, projectDir: fallbackDir });
  expect(await resolveSessionProject({ callerSessionId: 'promoted-side-chat-task' })).toEqual({ ok: true, projectDir: promotedSideChatDir });
  expect(await resolveSessionProject({ callerSessionId: 'from-existing-project', projectDir }))
    .toMatchObject({ ok: false, errorCode: 'NOT_FOUND' });
  await writeFile(path.join(root, 'sidebar-settings.json'), JSON.stringify({ hiddenProjectKeys: [`local:${projectDir}`] }));
  expect(await readNewTaskWorkspaceKind(projectDir)).toBe('dialogue');
  await expect(invokeCreate({
    id: 'from-hidden-existing-project', workingDir: projectDir, workspaceKind: 'project', agentKind: 'codex', model: 'fixture',
  })).resolves.toMatchObject({ workspaceKind: 'dialogue', projectDir: null });
});

it.each(['direct', 'bootstrap', 'deferred'])('keeps device project selection for visible sessions only (%s)', async route => {
  const root = normalizeWorkingDirForStorage(realpathSync(h.userDataDir!))!;
  const workingDir = `${root}/phone-selection`;
  await mkdir(workingDir);
  h.sqlite!.prepare(`
    INSERT INTO sessions (id, working_dir, project_dir, agent_kind, workspace_kind, source, status, created_at, updated_at)
    VALUES ('phone-existing', ?, ?, 'codex', 'project', 'desktop', 'active', 1, 1)
  `).run(workingDir, workingDir);
  const channel = route === 'deferred' ? 'maker:session:create-and-enqueue' : 'maker:create-session';
  const create = (id: string) => runDeviceLinkInvokeContext({
    channel, controllerDeviceId: 'phone', controllerPlatform: 'ios',
  }, async () => {
    const body = { id, workingDir, workspaceKind: 'project', agentKind: 'codex', model: 'fixture' };
    if (route === 'direct') return invokeCreate(body);
    const opts = readCreateSessionOpts(body);
    const membership = await projectForMakerSession(opts, route === 'deferred' ? 'deferred' : 'bootstrap');
    if (route === 'bootstrap') return { ...opts, ...membership };
    return invokeCreate({ ...body, ...membership });
  });
  await expect(create('phone-visible')).resolves.toMatchObject({ workspaceKind: 'project', workingDir, projectDir: workingDir });
  await writeFile(path.join(root, 'sidebar-settings.json'), JSON.stringify({ hiddenProjectKeys: [`local:${workingDir}`] }));
  await expect(create('phone-hidden')).resolves.toMatchObject({ workspaceKind: 'dialogue', workingDir, projectDir: null });
});

it.each([
  ['send', '.cindy-worktrees', 'pi'],
  ['goal', '.worktrees', 'codex'],
  ['plugin', '.claude/worktrees', 'acp'],
  ['legacy', '.xdt-worktrees', 'cc'],
] as const)('keeps an existing worktree under the visible unregistered project on %s creation', async (entry, container, agentKind) => {
  const db = h.sqlite!;
  const root = normalizeWorkingDirForStorage(realpathSync(h.userDataDir!))!;
  const projectDir = `${root}/repo`;
  const workingDir = `${projectDir}/${container}/feature`;
  await mkdir(workingDir, { recursive: true });
  db.prepare(`
    INSERT INTO sessions (id, working_dir, project_dir, agent_kind, workspace_kind, source, status, created_at, updated_at)
    VALUES ('repo-task', ?, ?, 'codex', 'project', 'desktop', 'active', 1, 1)
  `).run(projectDir, projectDir);
  const task = {
    id: `existing-wt-${entry}`, agentKind, model: 'fixture', workingDir, workspaceKind: 'project',
    ...(agentKind === 'acp' ? { providerId: 'acp-plugin:fixture:marker' } : {}),
  };
  const membership = { workspaceKind: 'project', projectDir, workingDir };
  await expect(invokeCreate(task)).resolves.toMatchObject(membership);
  expect(await h.handlers.get('local-db:sessions:list')!({}, 20, 'active')).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: task.id, ...membership })]),
  );
  expect(db.prepare('SELECT path FROM recent_workdirs').all()).toEqual([]);
  expect(await projectForNewTask(workingDir)).toEqual({ workspaceKind: 'dialogue', projectDir: null });
  expect(await readNewTaskWorkspaceKind(`${projectDir}/${container}`)).toBe('dialogue');
  const settings = path.join(root, 'sidebar-settings.json');
  for (const hidden of [projectDir, workingDir]) {
    await writeFile(settings, JSON.stringify({ hiddenProjectKeys: [`local:${hidden}`] }));
    expect(await readNewTaskWorkspaceKind(workingDir)).toBe('dialogue');
  }
  await expect(invokeCreate({ ...task, id: 'hidden-selection' }))
    .resolves.toMatchObject({ workspaceKind: 'dialogue', projectDir: null, workingDir });
});

it('keeps failed worktree probes unbound and throttles unexpected diagnostics', async () => {
  const projectDir = normalizeWorkingDirForStorage(realpathSync(h.userDataDir!))!;
  const workingDir = `${projectDir}/.cindy-worktrees/feature`;
  h.sqlite!.prepare("UPDATE sessions SET working_dir = ?, project_dir = ?, workspace_kind = 'project' WHERE id = 'codex-local'")
    .run(projectDir, projectDir);
  const existing = vi.spyOn(projectRoot, 'validateExistingLocalProjectDirectory')
    .mockResolvedValue({ ok: true, workingDir: projectDir });
  const probe = vi.mocked(realpath);
  const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
  const lookup = async (code: string) => {
    probe.mockRejectedValueOnce(Object.assign(new Error(workingDir), { code }));
    expect(await projectForUserTask(workingDir)).toEqual({ workspaceKind: 'dialogue', projectDir: null });
  };
  try {
    await lookup('ENOENT');
    await lookup('ENOTDIR');
    expect(h.projectWarn).not.toHaveBeenCalled();
    await lookup('EIO');
    await lookup('EIO');
    expect(h.projectWarn.mock.calls).toEqual([['Worktree realpath failed', { code: 'EIO' }]]);
    now.mockReturnValue(Date.now() + 60_000);
    await lookup('EACCES');
    expect(h.projectWarn).toHaveBeenCalledTimes(2);
    expect(h.projectWarn).toHaveBeenLastCalledWith('Worktree realpath failed', { code: 'EACCES' });
  } finally {
    now.mockRestore();
    probe.mockReset();
    existing.mockRestore();
  }
});

it.each(['all', 'archived'] as const)('keeps an unregistered local project whose sessions are all archived (%s)', async listFilter => {
  const db = h.sqlite!;
  const root = normalizeWorkingDirForStorage(realpathSync(h.userDataDir!))!;
  const workingDir = `${root}/archived-only-${listFilter}`;
  const deletedDir = `${root}/deleted-only-${listFilter}`;
  const worktreeProjectDir = `${root}/archived-wt-repo-${listFilter}`;
  const worktreeDir = `${worktreeProjectDir}/.claude/worktrees/archived-wt`;
  await mkdir(workingDir);
  await mkdir(deletedDir);
  await mkdir(worktreeDir, { recursive: true });
  db.prepare(`
    INSERT INTO sessions (id, working_dir, project_dir, agent_kind, workspace_kind, source, status, created_at, updated_at)
    VALUES ('archived-project-task', ?, ?, 'codex', 'project', 'desktop', 'archived', 1, 1),
           ('deleted-project-task', ?, ?, 'codex', 'project', 'desktop', 'deleted', 1, 1),
           ('archived-wt-task', ?, NULL, 'codex', 'project', 'desktop', 'archived', 1, 1)
  `).run(workingDir, workingDir, deletedDir, deletedDir, worktreeDir);

  const list = h.handlers.get('local-db:sessions:list')!;
  const activeRows = await list({}, 20, 'active');
  expect(activeRows).not.toEqual(expect.arrayContaining([
    expect.objectContaining({ id: 'archived-project-task' }),
  ]));
  const visibleRows = await list({}, 20, listFilter);
  expect(visibleRows).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: 'archived-project-task', status: 'archived', projectDir: workingDir, workspaceKind: 'project' }),
    expect.objectContaining({ id: 'archived-wt-task', status: 'archived', workingDir: worktreeDir, projectDir: null, workspaceKind: 'project' }),
  ]));
  expect(visibleRows).not.toEqual(expect.arrayContaining([
    expect.objectContaining({ id: 'deleted-project-task' }),
  ]));

  expect(await readNewTaskWorkspaceKind(workingDir)).toBe('project');
  await expect(invokeCreate({
    id: `create-from-archived-${listFilter}`, workingDir, workspaceKind: 'project', agentKind: 'codex', model: 'fixture',
  })).resolves.toMatchObject({ workspaceKind: 'project', workingDir, projectDir: workingDir });
  expect(await resolveSessionProject({ callerSessionId: 'archived-project-task' }))
    .toEqual({ ok: true, projectDir: workingDir });

  expect(await readNewTaskWorkspaceKind(worktreeProjectDir)).toBe('project');
  expect(await readNewTaskWorkspaceKind(worktreeDir)).toBe('project');
  expect(await projectForUserTask(worktreeDir)).toEqual({ workspaceKind: 'project', projectDir: worktreeProjectDir });
  await expect(invokeCreate({
    id: `create-from-archived-wt-main-${listFilter}`, workingDir: worktreeProjectDir, workspaceKind: 'project', agentKind: 'codex', model: 'fixture',
  })).resolves.toMatchObject({ workspaceKind: 'project', workingDir: worktreeProjectDir, projectDir: worktreeProjectDir });

  expect(await readNewTaskWorkspaceKind(deletedDir)).toBe('dialogue');
  await expect(invokeCreate({
    id: `create-from-deleted-${listFilter}`, workingDir: deletedDir, workspaceKind: 'project', agentKind: 'codex', model: 'fixture',
  })).resolves.toMatchObject({ workspaceKind: 'dialogue', projectDir: null });

  const settings = path.join(root, 'sidebar-settings.json');
  await writeFile(settings, JSON.stringify({ hiddenProjectKeys: [`local:${workingDir}`] }));
  expect(await readNewTaskWorkspaceKind(workingDir)).toBe('dialogue');
  await expect(invokeCreate({
    id: `create-from-hidden-archived-${listFilter}`, workingDir, workspaceKind: 'project', agentKind: 'codex', model: 'fixture',
  })).resolves.toMatchObject({ workspaceKind: 'dialogue', projectDir: null });
});

it.each(['direct', 'bootstrap', 'deferred'])('keeps device project selection for an archived-only unregistered project (%s)', async route => {
  const root = normalizeWorkingDirForStorage(realpathSync(h.userDataDir!))!;
  const workingDir = `${root}/phone-archived-${route}`;
  const deletedDir = `${root}/phone-deleted-${route}`;
  await mkdir(workingDir);
  await mkdir(deletedDir);
  h.sqlite!.prepare(`
    INSERT INTO sessions (id, working_dir, project_dir, agent_kind, workspace_kind, source, status, created_at, updated_at)
    VALUES ('phone-archived-only', ?, ?, 'codex', 'project', 'desktop', 'archived', 1, 1),
           ('phone-deleted-only', ?, ?, 'codex', 'project', 'desktop', 'deleted', 1, 1)
  `).run(workingDir, workingDir, deletedDir, deletedDir);
  const channel = route === 'deferred' ? 'maker:session:create-and-enqueue' : 'maker:create-session';
  const create = (id: string, dir: string) => runDeviceLinkInvokeContext({
    channel, controllerDeviceId: 'phone', controllerPlatform: 'ios',
  }, async () => {
    const body = { id, workingDir: dir, workspaceKind: 'project', agentKind: 'codex', model: 'fixture' };
    if (route === 'direct') return invokeCreate(body);
    const opts = readCreateSessionOpts(body);
    const membership = await projectForMakerSession(opts, route === 'deferred' ? 'deferred' : 'bootstrap');
    if (route === 'bootstrap') return { ...opts, ...membership };
    return invokeCreate({ ...body, ...membership });
  });
  await expect(create('phone-from-archived', workingDir)).resolves.toMatchObject({ workspaceKind: 'project', workingDir, projectDir: workingDir });
  await expect(create('phone-from-deleted', deletedDir)).resolves.toMatchObject({ workspaceKind: 'dialogue', workingDir: deletedDir, projectDir: null });
  await writeFile(path.join(root, 'sidebar-settings.json'), JSON.stringify({ hiddenProjectKeys: [`local:${workingDir}`] }));
  await expect(create('phone-from-hidden-archived', workingDir)).resolves.toMatchObject({ workspaceKind: 'dialogue', workingDir, projectDir: null });
});

it('excludes non-sidebar project sessions and non-ready or shared imports from the visible project fallback', async () => {
  const db = h.sqlite!;
  const root = normalizeWorkingDirForStorage(realpathSync(h.userDataDir!))!;
  let sequence = 0;
  const insertSession = async ({
    source = 'desktop', status = 'active', hiddenAt = null, remoteHostId = null,
    orcaRole = null, orcaRemoteLead = null,
  }: {
    source?: string; status?: string; hiddenAt?: number | null; remoteHostId?: string | null;
    orcaRole?: string | null; orcaRemoteLead?: string | null;
  }) => {
    sequence += 1;
    const dir = `${root}/excluded-${sequence}`;
    await mkdir(dir);
    db.prepare(`
      INSERT INTO sessions (id, working_dir, project_dir, agent_kind, workspace_kind, source, status,
        hidden_at, remote_host_id, orca_role, orca_remote_lead, created_at, updated_at)
      VALUES (?, ?, ?, 'codex', 'project', ?, ?, ?, ?, ?, ?, 1, 1)
    `).run(`excluded-task-${sequence}`, dir, dir, source, status, hiddenAt, remoteHostId, orcaRole, orcaRemoteLead);
    return { id: `excluded-task-${sequence}`, dir };
  };
  const addImport = (sessionId: string, source: string, status: string) => {
    db.prepare(`
      INSERT INTO session_imports (session_id, source, source_session_id, mode, status, imported_at, updated_at)
      VALUES (?, ?, ?, 'handoff', ?, 1, 1)
    `).run(sessionId, source, `${source}-${sessionId}`, status);
  };
  const expectDialogue = async ({ dir }: { dir: string }) => {
    expect(await readNewTaskWorkspaceKind(dir)).toBe('dialogue');
    await expect(invokeCreate({
      id: `create-${path.basename(dir)}`, workingDir: dir, workspaceKind: 'project', agentKind: 'codex', model: 'fixture',
    })).resolves.toMatchObject({ workspaceKind: 'dialogue', projectDir: null });
  };
  await expectDialogue(await insertSession({ hiddenAt: 1 }));
  await expectDialogue(await insertSession({ status: 'deleted' }));
  await expectDialogue(await insertSession({ remoteHostId: 'remote-host' }));
  await expectDialogue(await insertSession({ orcaRole: 'worker' }));
  await expectDialogue(await insertSession({ orcaRemoteLead: '{"releasedAt":1}' }));
  await expectDialogue(await insertSession({ source: 'review' }));
  await expectDialogue(await insertSession({ source: 'side-chat' }));
  await expectDialogue(await insertSession({ source: 'shared' }));
  const failedImport = await insertSession({});
  addImport(failedImport.id, 'codex', 'failed');
  await expectDialogue(failedImport);
  const importing = await insertSession({});
  addImport(importing.id, 'codex', 'importing');
  await expectDialogue(importing);
  const sharedImport = await insertSession({ source: 'shared' });
  addImport(sharedImport.id, 'shared', 'ready');
  await expectDialogue(sharedImport);
  db.prepare("INSERT INTO bot_profiles (id, status, hidden_at) VALUES ('bot-canonical', 'active', NULL)").run();
  const botCanonical = await insertSession({ source: 'bot' });
  db.prepare("INSERT INTO bot_session_links (session_id, bot_id, role) VALUES (?, 'bot-canonical', 'canonical')")
    .run(botCanonical.id);
  await expectDialogue(botCanonical);
  db.prepare("INSERT INTO bot_profiles (id, status, hidden_at) VALUES ('bot-task', 'active', NULL)").run();
  const botTaskDir = `${root}/bot-task-project`;
  await mkdir(botTaskDir);
  db.prepare(`
    INSERT INTO sessions (id, working_dir, project_dir, agent_kind, workspace_kind, source, created_at, updated_at)
    VALUES ('bot-task', ?, ?, 'codex', 'project', 'bot', 1, 1)
  `).run(botTaskDir, botTaskDir);
  db.prepare("INSERT INTO bot_session_links (session_id, bot_id, role) VALUES ('bot-task', 'bot-task', 'routine')").run();
  expect(await readNewTaskWorkspaceKind(botTaskDir)).toBe('project');
  await expect(invokeCreate({
    id: 'from-bot-task-project', workingDir: botTaskDir, workspaceKind: 'project', agentKind: 'codex', model: 'fixture',
  })).resolves.toMatchObject({ workspaceKind: 'project', projectDir: botTaskDir });
});

it.each([
  ['.claude/worktrees/x', false],
  ['.worktrees/x', false],
  ['.claude/worktrees/x', true],
] as const)('keeps the sidebar project when project_dir is a worktree (%s, archived import: %s)', async (suffix, imported) => {
  const db = h.sqlite!;
  const root = normalizeWorkingDirForStorage(realpathSync(h.userDataDir!))!;
  const projectDir = `${root}/repo`;
  const workingDir = `${projectDir}/${suffix}`;
  await mkdir(workingDir, { recursive: true });
  db.prepare('INSERT INTO recent_workdirs VALUES (?, 1)').run(workingDir);
  const task = { workspaceKind: 'project' as const, agentKind: 'codex' as const, model: 'fixture' };
  await expect(invokeCreate({ ...task, id: 'checkout', workingDir }))
    .resolves.toMatchObject({ workspaceKind: 'project', projectDir: workingDir });
  if (imported) {
    db.prepare("UPDATE sessions SET status = 'archived' WHERE id = 'checkout'").run();
    db.prepare(`
      INSERT INTO session_imports (session_id, source, source_session_id, mode, status, imported_at, updated_at)
      VALUES ('checkout', 'claude-code', 'src-checkout', 'handoff', 'ready', 1, 1)
    `).run();
  }

  const settings = path.join(root, 'sidebar-settings.json');
  await writeFile(settings, JSON.stringify({ hiddenProjectKeys: [`local:${projectDir}`] }));
  expect(await readNewTaskWorkspaceKind(projectDir)).toBe('dialogue');
  await writeFile(settings, JSON.stringify({ hiddenProjectKeys: [] }));
  expect(await readNewTaskWorkspaceKind(projectDir)).toBe('project');
  await expect(invokeCreate({ ...task, id: 'sidebar', workingDir: projectDir }))
    .resolves.toMatchObject({ workspaceKind: 'project', projectDir, workingDir: projectDir });
});

it.each([
  ['.claude/worktrees/x', 'active'],
  ['.worktrees/x', 'active'],
  ['.claude/worktrees/x', 'archived'],
] as const)('keeps imported null-project_dir worktree sessions as projects directly and from the main directory (%s, %s)', async (suffix, status) => {
  const db = h.sqlite!;
  const root = normalizeWorkingDirForStorage(realpathSync(h.userDataDir!))!;
  const projectDir = `${root}/imported-wt-repo`;
  const workingDir = `${projectDir}/${suffix}`;
  await mkdir(workingDir, { recursive: true });
  runSessionImportTransaction(db, {
    action: 'begin',
    now: 3,
    session: {
      id: 'imported-wt',
      title: 'Imported worktree',
      workingDir,
      workspaceKind: 'project',
      agentKind: 'codex',
      model: 'fixture',
      status,
      createdAt: 1,
      updatedAt: 2,
      userSendAt: 2,
    },
    record: {
      source: 'claude-code',
      sourceSessionId: `src-${suffix}-${status}`,
      originalCwd: workingDir,
      mode: 'handoff',
    },
  });
  runSessionImportTransaction(db, {
    action: 'commit',
    sessionId: 'imported-wt',
    now: 4,
    unhide: true,
    status: 'ready',
  });
  expect(db.prepare("SELECT project_dir FROM sessions WHERE id = 'imported-wt'").get())
    .toEqual({ project_dir: null });

  const settings = path.join(root, 'sidebar-settings.json');
  const task = { workspaceKind: 'project' as const, agentKind: 'codex' as const, model: 'fixture' };
  try {
    expect(await readNewTaskWorkspaceKind(workingDir)).toBe('project');
    expect(await readNewTaskWorkspaceKind(projectDir)).toBe('project');

    await writeFile(settings, JSON.stringify({ hiddenProjectKeys: [`local:${projectDir}`] }));
    expect(await readNewTaskWorkspaceKind(projectDir)).toBe('dialogue');
    await expect(invokeCreate({ ...task, id: 'hidden-main', workingDir: projectDir }))
      .resolves.toMatchObject({ workspaceKind: 'dialogue', projectDir: null });

    await writeFile(settings, JSON.stringify({ hiddenProjectKeys: [`local:${workingDir}`] }));
    expect(await readNewTaskWorkspaceKind(workingDir)).toBe('dialogue');
    await expect(invokeCreate({ ...task, id: 'hidden-wt', workingDir }))
      .resolves.toMatchObject({ workspaceKind: 'dialogue', projectDir: null });

    await writeFile(settings, JSON.stringify({ hiddenProjectKeys: [] }));
    await expect(invokeCreate({ ...task, id: 'direct-wt', workingDir }))
      .resolves.toMatchObject({ workspaceKind: 'project', projectDir: workingDir, workingDir });
    db.prepare("DELETE FROM sessions WHERE id = 'direct-wt'").run();

    await expect(invokeCreate({ ...task, id: 'main-dir', workingDir: projectDir }))
      .resolves.toMatchObject({ workspaceKind: 'project', projectDir, workingDir: projectDir });
  } finally {
    await writeFile(settings, JSON.stringify({ hiddenProjectKeys: [] }));
  }
});

it('keeps a new local task in an existing visible project when only null-project_dir worktree sessions exist', async () => {
  const db = h.sqlite!;
  const root = normalizeWorkingDirForStorage(realpathSync(h.userDataDir!))!;
  const createWorktreeCase = async (name: string, worktreeSuffix: string, options?: {
    imported?: boolean;
    status?: string;
    hiddenAt?: number | null;
    remoteHostId?: string | null;
    projectDir?: string | null;
    importSource?: string;
    importStatus?: string;
  }) => {
    const projectDir = `${root}/${name}`;
    const workingDir = `${projectDir}/${worktreeSuffix}`;
    await mkdir(workingDir, { recursive: true });
    const id = `wt-${name}`;
    db.prepare(`
      INSERT INTO sessions (id, working_dir, project_dir, agent_kind, workspace_kind, status, hidden_at, remote_host_id, created_at, updated_at)
      VALUES (?, ?, ?, 'codex', 'project', ?, ?, ?, 1, 1)
    `).run(id, workingDir, options?.projectDir ?? null, options?.status ?? 'active', options?.hiddenAt ?? null, options?.remoteHostId ?? null);
    if (options?.imported) {
      db.prepare(`
        INSERT INTO session_imports (session_id, source, source_session_id, mode, status, imported_at, updated_at)
        VALUES (?, ?, ?, 'handoff', ?, 1, 1)
      `).run(id, options.importSource ?? 'claude-code', `src-${id}`, options.importStatus ?? 'ready');
    }
    return { id, projectDir, workingDir };
  };

  const importedClaudeWt = await createWorktreeCase('wt-imported-claude', '.claude/worktrees/x', { imported: true });
  const archivedImportedWt = await createWorktreeCase('wt-archived-imported-claude', '.claude/worktrees/x', {
    imported: true,
    status: 'archived',
  });
  const plainClaudeWt = await createWorktreeCase('wt-plain-claude', '.claude/worktrees/x');
  const plainWorktreesWt = await createWorktreeCase('wt-plain-worktrees', '.worktrees/x');
  const plainCindyWt = await createWorktreeCase('wt-plain-cindy', '.cindy-worktrees/x');
  const plainLegacyCindyWt = await createWorktreeCase('wt-plain-xdt', '.xdt-worktrees/x');
  const nestedInWorktree = await createWorktreeCase('wt-nested-inside', '.claude/worktrees/x/sub/dir');
  const wildcardProject = await createWorktreeCase('wt_like%100', '.worktrees/x');
  const doubleSlashWt = await createWorktreeCase('wt-double-slash', '.claude/worktrees/x');
  db.prepare('UPDATE sessions SET working_dir = ? WHERE id = ?')
    .run(`${doubleSlashWt.projectDir}//.claude//worktrees/x`, doubleSlashWt.id);

  for (const item of [
    importedClaudeWt,
    archivedImportedWt,
    plainClaudeWt,
    plainWorktreesWt,
    plainCindyWt,
    plainLegacyCindyWt,
    nestedInWorktree,
    wildcardProject,
    doubleSlashWt,
  ]) {
    expect(await readNewTaskWorkspaceKind(item.projectDir)).toBe('project');
    await expect(invokeCreate({
      id: `create-${item.id}`,
      workingDir: item.projectDir,
      workspaceKind: 'project',
      agentKind: 'codex',
      model: 'fixture',
    })).resolves.toMatchObject({
      workspaceKind: 'project',
      workingDir: item.projectDir,
      projectDir: item.projectDir,
    });
    expect(await resolveSessionProject({ callerSessionId: item.id }))
      .toEqual({ ok: true, projectDir: item.projectDir });
  }

  await writeFile(path.join(root, 'sidebar-settings.json'), JSON.stringify({ hiddenProjectKeys: [`local:${importedClaudeWt.projectDir}`] }));
  expect(await readNewTaskWorkspaceKind(importedClaudeWt.projectDir)).toBe('dialogue');
  await expect(invokeCreate({
    id: 'create-hidden-wt-imported',
    workingDir: importedClaudeWt.projectDir,
    workspaceKind: 'project',
    agentKind: 'codex',
    model: 'fixture',
  })).resolves.toMatchObject({ workspaceKind: 'dialogue', projectDir: null });
  await writeFile(path.join(root, 'sidebar-settings.json'), JSON.stringify({ hiddenProjectKeys: [] }));

  const otherProject = `${root}/wt-other-explicit-project`;
  await mkdir(otherProject, { recursive: true });
  const containerOnlyClaude = await createWorktreeCase('wt-only-claude-container', '.claude/worktrees');
  const containerTrailingSlash = await createWorktreeCase('wt-only-worktrees-slash', '.worktrees');
  db.prepare('UPDATE sessions SET working_dir = ? WHERE id = ?')
    .run(`${containerTrailingSlash.projectDir}/.worktrees/`, containerTrailingSlash.id);
  const wrongContainer = await createWorktreeCase('wt-wrong-container', '.worktrees-other/x');
  const subprojectWt = await createWorktreeCase('wt-subproject', 'apps/sub/.claude/worktrees/x');
  const explicitOtherProject = await createWorktreeCase('wt-explicit-other', '.worktrees/x', { projectDir: otherProject });
  const hiddenWt = await createWorktreeCase('wt-hidden-session', '.claude/worktrees/x', { hiddenAt: 1 });
  const remoteWt = await createWorktreeCase('wt-remote-session', '.claude/worktrees/x', { remoteHostId: 'remote-host' });
  const failedImportWt = await createWorktreeCase('wt-failed-import', '.claude/worktrees/x', {
    imported: true,
    importStatus: 'failed',
  });
  const sharedImportWt = await createWorktreeCase('wt-shared-import', '.claude/worktrees/x', {
    imported: true,
    importSource: 'shared',
  });
  const prefixBase = `${root}/wt-prefix`;
  await mkdir(prefixBase, { recursive: true });
  await createWorktreeCase('wt-prefix-sibling', '.worktrees/x');
  const wildcardSibling = `${root}/wtXlikeY100`;
  await mkdir(wildcardSibling, { recursive: true });
  const nestedWtOwner = await createWorktreeCase('wt-nested-owner', '.claude/worktrees/a/.worktrees/b');
  const nestedWtDir = `${nestedWtOwner.projectDir}/.claude/worktrees/a`;

  for (const [dir, projectDir] of [
    [plainClaudeWt.workingDir, plainClaudeWt.projectDir],
    [plainWorktreesWt.workingDir, plainWorktreesWt.projectDir],
    [nestedWtDir, nestedWtOwner.projectDir],
  ]) {
    expect(await readNewTaskWorkspaceKind(dir)).toBe('project');
    expect(await projectForUserTask(dir)).toEqual({ workspaceKind: 'project', projectDir });
  }

  for (const dir of [
    containerOnlyClaude.projectDir,
    containerTrailingSlash.projectDir,
    wrongContainer.projectDir,
    subprojectWt.projectDir,
    explicitOtherProject.projectDir,
    hiddenWt.projectDir,
    remoteWt.projectDir,
    failedImportWt.projectDir,
    sharedImportWt.projectDir,
    prefixBase,
    wildcardSibling,
    explicitOtherProject.workingDir,
    hiddenWt.workingDir,
    remoteWt.workingDir,
    failedImportWt.workingDir,
    sharedImportWt.workingDir,
  ]) {
    expect(await readNewTaskWorkspaceKind(dir)).toBe('dialogue');
  }

  if (process.platform !== 'win32') {
    const wrongCaseWt = await createWorktreeCase('wt-wrong-case', '.Worktrees/x');
    expect(await readNewTaskWorkspaceKind(wrongCaseWt.projectDir)).toBe('dialogue');
  }

  const winProject = 'C:/École';
  const winWorkingDir = 'C:\\École\\.CLAUDE\\WORKTREES\\x';
  db.prepare("UPDATE sessions SET working_dir = ?, project_dir = NULL, workspace_kind = 'project' WHERE id = 'codex-local'")
    .run(winWorkingDir);
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const absolute = process.platform === 'win32'
    ? undefined
    : vi.spyOn(path, 'isAbsolute').mockImplementation(path.win32.isAbsolute);
  const existing = vi.spyOn(projectRoot, 'validateExistingLocalProjectDirectory')
    .mockResolvedValue({ ok: true, workingDir: winProject });
  try {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    expect(await readNewTaskWorkspaceKind(winProject)).toBe('project');
    expect(await projectForUserTask(winProject)).toEqual({ workspaceKind: 'project', projectDir: winProject });
    expect(await readNewTaskWorkspaceKind('C:/école')).toBe('project');
    expect(await projectForUserTask('C:/école')).toEqual({ workspaceKind: 'project', projectDir: 'C:/école' });
    expect(await readNewTaskWorkspaceKind('C:/Ecole')).toBe('dialogue');
  } finally {
    Object.defineProperty(process, 'platform', platform);
    existing.mockRestore();
    absolute?.mockRestore();
  }
});

it.each([true, false])('preserves Windows non-ASCII project paths (ready import: %s)', async (imported) => {
  const db = h.sqlite!;
  const directory = 'C:/École';
  db.prepare("UPDATE sessions SET working_dir = ?, project_dir = ?, workspace_kind = 'project' WHERE id = 'codex-local'")
    .run(directory, directory);
  if (imported) {
    runSessionImportTransaction(db, { action: 'adopt', sessionId: 'codex-local', source: 'codex', sourceSessionId: 'legacy', now: 1 });
  }
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const absolute = process.platform === 'win32'
    ? undefined
    : vi.spyOn(path, 'isAbsolute').mockImplementation(path.win32.isAbsolute);
  const existing = vi.spyOn(projectRoot, 'validateExistingLocalProjectDirectory')
    .mockResolvedValue({ ok: true, workingDir: directory });
  try {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    expect(await readNewTaskWorkspaceKind(directory)).toBe('project');
    expect(await projectForUserTask(directory)).toEqual({ workspaceKind: 'project', projectDir: directory });
    expect(await readNewTaskWorkspaceKind('C:/école')).toBe('project');
    expect(await projectForUserTask('C:/école')).toEqual({ workspaceKind: 'project', projectDir: 'C:/école' });
    expect(await readNewTaskWorkspaceKind('C:/Ecole')).toBe('dialogue');
  } finally {
    Object.defineProperty(process, 'platform', platform);
    existing.mockRestore();
    absolute?.mockRestore();
  }
});

it('keeps a worktree under a visible unregistered Windows UNC share root', async () => {
  const projectDir = '//server/share';
  const workingDir = `${projectDir}/.worktrees/feature`;
  h.sqlite!.prepare("UPDATE sessions SET working_dir = ?, project_dir = ?, workspace_kind = 'project' WHERE id = 'codex-local'")
    .run(projectDir, projectDir);

  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const { normalize, dirname, relative, join } = path;
  const pathMocks = process.platform === 'win32' ? [] : [
    vi.spyOn(path, 'normalize').mockImplementation(dir => dir.startsWith('//') ? path.win32.normalize(dir) : normalize(dir)),
    vi.spyOn(path, 'dirname').mockImplementation(dir => dir.startsWith('\\\\') ? path.win32.dirname(dir) : dirname(dir)),
    vi.spyOn(path, 'relative').mockImplementation((from, to) => from.startsWith('\\\\') ? path.win32.relative(from, to) : relative(from, to)),
    vi.spyOn(path, 'join').mockImplementation((...parts) => parts[0]?.startsWith('//') ? path.win32.join(...parts) : join(...parts)),
  ];
  const existing = vi.spyOn(projectRoot, 'validateExistingLocalProjectDirectory')
    .mockResolvedValue({ ok: true, workingDir: projectDir });
  const probe = vi.mocked(realpath).mockResolvedValueOnce(path.win32.normalize(workingDir));
  try {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    expect(await projectForUserTask(workingDir)).toEqual({ workspaceKind: 'project', projectDir });
  } finally {
    Object.defineProperty(process, 'platform', platform);
    probe.mockReset();
    existing.mockRestore();
    for (const mock of pathMocks) mock.mockRestore();
  }
});

it('only infers visible, ready local imports and respects exact registration and explicit opt-out', async () => {
  const db = h.sqlite!;
  const root = normalizeWorkingDirForStorage(realpathSync(h.userDataDir!))!;
  const workingDir = `${root}/imported-project`;
  const registeredDir = `${root}/registered-project`;
  await mkdir(workingDir);
  await mkdir(registeredDir);
  db.prepare("UPDATE sessions SET working_dir = ?, workspace_kind = 'project' WHERE id = 'codex-local'").run(workingDir);
  runSessionImportTransaction(db, { action: 'adopt', sessionId: 'codex-local', source: 'codex', sourceSessionId: 'legacy', now: 1 });
  db.prepare(`
    INSERT INTO sessions (id, working_dir, project_dir, agent_kind, workspace_kind, source, status, created_at, updated_at)
    VALUES ('archived-import-parent', ?, ?, 'codex', 'project', 'side-chat', 'archived', 1, 1)
  `).run(workingDir, workingDir);
  expect(await readNewTaskWorkspaceKind(workingDir)).toBe('project');
  expect(await readNewTaskWorkspaceKind(workingDir + '/missing')).toBe('dialogue');
  const task = { workingDir, workspaceKind: 'project', agentKind: 'codex' };
  await expect(invokeCreate({ ...task, id: 'no-project', projectDir: null }))
    .resolves.toMatchObject({ workspaceKind: 'dialogue', projectDir: null });
  db.prepare('INSERT INTO recent_workdirs VALUES (?, 1)').run(registeredDir);
  await expect(invokeCreate({ workingDir: registeredDir, workspaceKind: 'project', agentKind: 'codex', id: 'registered' }))
    .resolves.toMatchObject({ workspaceKind: 'project', projectDir: registeredDir });
  expect(db.prepare('SELECT path FROM recent_workdirs').all()).toEqual([{ path: registeredDir }]);
  db.prepare('DELETE FROM recent_workdirs').run();
  expect(await resolveSessionProject({ callerSessionId: 'registered' })).toEqual({ ok: true, projectDir: registeredDir });
  db.prepare("UPDATE sessions SET hidden_at = 1 WHERE id = 'registered'").run();
  expect(await resolveSessionProject({ callerSessionId: 'registered' })).toMatchObject({ ok: false });
  db.prepare("UPDATE sessions SET hidden_at = NULL WHERE id = 'registered'").run();
  expect(await resolveSessionProject({ callerSessionId: 'archived-import-parent' })).toEqual({ ok: true, projectDir: workingDir });
  db.prepare("UPDATE session_imports SET status = 'failed'").run();
  expect(await resolveSessionProject({ callerSessionId: 'archived-import-parent' })).toMatchObject({ ok: false });
  expect(await readNewTaskWorkspaceKind(workingDir)).toBe('dialogue');
  db.prepare("UPDATE session_imports SET status = 'ready'").run();
  db.prepare("UPDATE sessions SET hidden_at = 1 WHERE id = 'codex-local'").run();
  expect(await resolveSessionProject({ callerSessionId: 'archived-import-parent' })).toMatchObject({ ok: false });
  expect(await readNewTaskWorkspaceKind(workingDir)).toBe('dialogue');
  db.prepare("UPDATE sessions SET hidden_at = NULL, remote_host_id = 'remote' WHERE id = 'codex-local'").run();
  expect(await resolveSessionProject({ callerSessionId: 'archived-import-parent' })).toMatchObject({ ok: false });
  expect(await readNewTaskWorkspaceKind(workingDir)).toBe('dialogue');
});

it('retains separate subprojects after binding worktrees and refreshing the task list', async () => {
  const repo = normalizeWorkingDirForStorage(realpathSync(h.userDataDir!))!;
  const db = h.sqlite!;
  const register = db.prepare('INSERT INTO recent_workdirs VALUES (?, 1)');
  const expected = [];
  for (const id of ['first', 'second']) {
    const projectDir = `${repo}/apps/${id}`;
    const workingDir = `${repo}/.cindy-worktrees/${id}`;
    await mkdir(projectDir, { recursive: true });
    register.run(projectDir);
    if (id === 'second') register.run(repo);
    await invokeCreate({ id, agentKind: 'codex', workspaceKind: 'project', workingDir: projectDir });
    await invokeUpdate(id, { workingDir });
    expect(db.prepare('SELECT project_dir, working_dir FROM sessions WHERE id = ?').get(id))
      .toEqual({ project_dir: projectDir, working_dir: workingDir });
    expected.push(expect.objectContaining({ id, projectDir, workingDir, workspaceKind: 'project' }));
  }
  expect(await h.handlers.get('local-db:sessions:list')!({}, 20, 'active')).toEqual(expect.arrayContaining(expected));
});

it.each(['visible', 'hidden', 'missing', 'unregistered'])('checks the %s local plugin worktree source before assigning a project', async state => {
  const baseRepo = normalizeWorkingDirForStorage(realpathSync(h.userDataDir!))!;
  const sourceDir = baseRepo + '/child';
  const workingDir = baseRepo + '/.cindy-worktrees/task';
  if (state !== 'missing') await mkdir(sourceDir);
  if (state !== 'unregistered') h.sqlite!.prepare('INSERT INTO recent_workdirs VALUES (?, 1)').run(sourceDir);
  if (state === 'hidden') {
    await writeFile(path.join(baseRepo, 'sidebar-settings.json'), JSON.stringify({ hiddenProjectKeys: [`local:${sourceDir}`] }));
  }
  const create = vi.fn(async (request: CreateWorktreeReq) => ({
    ok: true as const, meta: { ...request, path: workingDir, branch: 'cindy/task', createdAt: '2026-01-01T00:00:00.000Z' },
  }));
  registerSessionIpc(undefined, { localPluginWorktrees: { create, discard: vi.fn() } });
  const row = await invokeCreate({
    id: 'plugin-child', agentKind: 'acp', providerId: 'acp-plugin:fixture:marker',
    workspaceKind: 'project', workingDir: baseRepo,
    localPluginWorktree: { sourceDir, name: 'task', sourceBranch: 'feature/marker' },
  });
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ baseRepo, sourceBranch: 'feature/marker' }), expect.any(Function));
  expect(row).toMatchObject({
    workingDir, worktreePath: workingDir, projectDir: state === 'visible' ? sourceDir : null,
    workspaceKind: state === 'visible' ? 'project' : 'dialogue',
  });
});

it('only persists a creating session supplied by the host and keeps it immutable through renderer edits', async () => {
  const createdBySession = { kind: 'session', sessionId: 'bot-local', botId: 'fixture-bot' } as const;
  const body = { agentKind: 'codex', model: 'fixture', workspaceKind: 'dialogue', createdBySession } as const;
  const read = h.sqlite!.prepare('SELECT title, created_by_session FROM sessions WHERE id = ?');
  await invokeCreate({ id: 'renderer-task', ...body });
  expect(read.get('renderer-task')).toMatchObject({ created_by_session: null });

  await openSession({ id: 'host-task', body });
  const get = h.handlers.get('local-db:sessions:get')!;
  expect(await get({}, 'host-task')).toMatchObject({ createdBySession });

  const forged = { kind: 'session', sessionId: 'cc-local' };
  for (const [id, origin] of [['renderer-task', null], ['host-task', JSON.stringify(createdBySession)]] as const) {
    await invokeUpdate(id, { title: 'Updated', createdBySession: forged });
    expect(read.get(id)).toEqual({ title: 'Updated', created_by_session: origin });
    await expect(invokePatchMeta(id, { title: 'Patched', createdBySession: forged }))
      .rejects.toMatchObject({ code: 'INVALID_PARAMS', message: expect.stringContaining('createdBySession') });
    expect(read.get(id)).toEqual({ title: 'Updated', created_by_session: origin });
  }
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
    await expect(
      withSendToSessionLock(request.sessionId, async () => 'acquired-while-checkout-in-flight'),
    ).resolves.toBe('acquired-while-checkout-in-flight');
    await vi.waitFor(() => expect(hasSendToSessionLock(request.sessionId)).toBe(false), { interval: 1 });
    await expect(invokeCreate(body)).rejects.toThrow('The task already exists');
    expect(create).toHaveBeenCalledOnce();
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

it.each([
  { remoteHostId: 'ssh-host' }, { orcaRole: 'worker' },
  { localPluginWorktree: { name: 'fixture', sourceBranch: 'main', sourceDir: '../other' } },
])(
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

it('forwards throttled worktree creation progress to the local renderer sender during local ACP checkout', async () => {
  const baseRepo = path.join(h.userDataDir!, 'repo-progress');
  const managedPath = path.join(baseRepo, '.cindy-worktrees', 'fixture');
  await mkdir(baseRepo);
  let destroyed = false;
  const send = vi.fn();
  const create = vi.fn(async (
    input: CreateWorktreeReq,
    _assertCurrent: () => void,
    onProgress?: (progress: WorktreeProvisioningProgress) => void,
  ): Promise<CreateWorktreeResp> => {
    onProgress?.({ phase: 'cloning', filesTotal: 300_000 });
    onProgress?.({ phase: 'cloning', percent: 20, filesDone: 60_000, filesTotal: 300_000, bytesText: '16.0/80.0 GiB' });
    onProgress?.({ phase: 'cloning', percent: 100, filesDone: 300_000, filesTotal: 300_000, bytesText: '80.0/80.0 GiB' });
    onProgress?.({ phase: 'checkout' });
    destroyed = true;
    onProgress?.({ phase: 'refreshing' });
    return {
      ok: true,
      meta: { ...input, path: managedPath, branch: 'cindy/fixture', createdAt: '2026-01-01T00:00:00.000Z' },
    };
  });
  registerSessionIpc(undefined, { localPluginWorktrees: { create, discard: vi.fn() } });
  const handler = h.handlers.get('local-db:sessions:create')!;
  await expect(handler(
    { sender: { id: 7, isDestroyed: () => destroyed, send } },
    {
      id: 'acp-progress', agentKind: 'acp', providerId: 'acp-plugin:fixture:marker',
      model: 'fixture-model', workspaceKind: 'project', workingDir: baseRepo,
      localPluginWorktree: { name: 'fixture', sourceBranch: 'main' },
    },
  )).resolves.toMatchObject({ workingDir: normalizeWorkingDirForStorage(managedPath) });

  expect(send.mock.calls).toEqual([
    [WORKTREE_PROVISIONING_CHANNELS.CREATE_PROGRESS, {
      sessionId: 'acp-progress',
      progress: { phase: 'cloning', filesTotal: 300_000 },
    }],
    [WORKTREE_PROVISIONING_CHANNELS.CREATE_PROGRESS, {
      sessionId: 'acp-progress',
      progress: { phase: 'cloning', percent: 100, filesDone: 300_000, filesTotal: 300_000, bytesText: '80.0/80.0 GiB' },
    }],
    [WORKTREE_PROVISIONING_CHANNELS.CREATE_PROGRESS, {
      sessionId: 'acp-progress',
      progress: { phase: 'checkout' },
    }],
  ]);
});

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
    const notifyPluginSessionCreated = vi.fn();
    registerMakerSessionCreateHandler({ handle: (name: string, handler: (...args: unknown[]) => unknown) => h.handlers.set(name, handler) } as never, {
      creationOwner: () => h.client!, withSessionLock: withSendToSessionLock,
      bootstrapSession: async opts => {
        const hold = deferred(); holds.set(opts.id!, hold); entered.push(opts.id!);
        await hold.promise;
        return { session: { id: opts.id!, agentKind: 'codex', workDir: opts.workingDir, capabilities: {} },
          didCreateSessionRow: true, didInjectOrcaInstructions: false, didInjectProjectContext: false };
      },
      markOrcaRoleIfNeeded: async () => {}, markKnownNonOrcaIfApplicable() {},
      sendWorkerReadyMessage: vi.fn(), broadcastSessionCreated: broadcast, notifyPluginSessionCreated,
      logCreateSession() {}, warnStderr() {},
    });
    setSessionRouteLockImplementation(withSendToSessionLock);
    return { holds, entered, broadcast, notifyPluginSessionCreated,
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
    expect(f.notifyPluginSessionCreated).not.toHaveBeenCalled();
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
      expect(f.notifyPluginSessionCreated).not.toHaveBeenCalled();
      f.holds.get('codex-local')!.resolve(); f.holds.get('cc-local')!.resolve();
      await Promise.all([fresh, sibling]);
      expect(f.broadcast.mock.calls.map(call => call[0]).sort()).toEqual(['cc-local', 'codex-local']);
      expect(f.notifyPluginSessionCreated.mock.calls.map(([input]) => input.sessionId).sort()).toEqual(['cc-local', 'codex-local']);
    } finally { oldHold.resolve(); for (const hold of f.holds.values()) hold.resolve(); await Promise.all([old, sibling, terminal]); }
  });
  it.each(['archived', 'deleted'] as const)('%s retires deferred credential selection and quiet archive eligibility without dispatch', async status => {
    const sessionId = 'codex-local';
    const siblingId = 'cc-local';
    const registry = createTurnNotificationRegistry();
    const handoff = {
      mode: 'silent', presetSilent: true,
      queuedInput: { origin: { kind: 'session', senderSessionId: 'dispatcher', displayText: 'quiet handoff' } },
    } as const;
    const policy = { startedAtMs: 1000, createdForSilentDispatch: true };
    const deferQuietArchive = (id: string) => {
      registry.beginTurn(id, { ...handoff, quietArchive: policy });
      const attempt = registry.settleTurn(id, 'done').quietArchiveAttempt!;
      attempt.finish('collaboration');
      return attempt;
    };
    const attempt = deferQuietArchive(sessionId);
    const siblingAttempt = deferQuietArchive(siblingId);
    const wake = vi.fn();
    const persistRoute = vi.fn(async () => {});
    const credential = new PendingCredentialSwitchService({
      maker: { listActiveSessions: () => [], closeSession: async () => {} },
      onApplied: wake,
      persistRoute,
    });
    const onAdmission = vi.fn((id: string) => {
      expect(credential.has(id)).toBe(true);
      expect(attempt.isCurrent()).toBe(true);
    });
    setSessionRuntimeCleanup(createSessionRuntimeCleanup({
      cancelDeferredQuietArchive: id => registry.cancelDeferredQuietArchive(id),
      cancelPendingRemoteStart: () => { expect(attempt.isCurrent()).toBe(false); },
      discardWorkingDirectoryRecovery: () => {},
      clearDeferredCredentialSelection: id => credential.clearDeferredSelection(id),
      broadcastSessionRuntimeProjection: async () => {},
      log: { debug() {} },
    }), onAdmission);
    credential.register(sessionId, {
      model: 'next', providerId: 'next-source', agentKind: 'codex',
      deferredSelection: { agentKind: 'codex', effort: 'high', fastMode: true, clearScheduledBaseline: false },
    });
    try {
      expect((await patchSessionMetaInDb(sessionId, { status })).status).toBe(status);
      expect(onAdmission).toHaveBeenCalledExactlyOnceWith(sessionId);
      expect(credential.has(sessionId)).toBe(false);
      cleanupSessionRuntimeForTerminalStatus(sessionId, status);
      attempt.finish('collaboration');
      expect(registry.beginTurn(sessionId, handoff).quietArchive).toBeUndefined();
      expect(siblingAttempt.isCurrent()).toBe(true);
      expect(registry.beginTurn(siblingId, handoff).quietArchive).toEqual(policy);
      await credential.onTurnSettled(sessionId);
      expect(persistRoute).not.toHaveBeenCalled();
      expect(wake).not.toHaveBeenCalled();
    } finally {
      credential.clear(sessionId);
    }
  });

  it.each([
    { change: 'terminal cleanup', status: 'archived', recycle: true },
    { change: 'attempt cancelled before commit', status: 'active', recycle: false },
    { change: 'user input after commit', status: 'archived', recycle: false },
    { change: 'owner changed after commit', status: 'archived', recycle: false },
  ])('checks quiet archive and worktree recycling with $change', async ({ change, status, recycle }) => {
    const sessionId = 'codex-local';
    const sqlite = h.sqlite!;
    sqlite.exec(`
      CREATE TABLE schedules (target_session_id TEXT, status TEXT);
      CREATE TABLE session_goals (session_id TEXT, status TEXT);
      CREATE TABLE shared_task_events (shared_task_id TEXT, session_id TEXT, revision INTEGER,
        kind TEXT, terminal INTEGER, snapshot TEXT, recorded_at INTEGER,
        PRIMARY KEY (shared_task_id, kind, revision));
      CREATE TABLE agent_input_queue_snapshots (session_id TEXT, payload TEXT);
      CREATE TABLE im_bindings (target_session_id TEXT);
    `);
    const db = drizzle(sqlite, { schema });
    h.client = { ...createDbClientForHandle({ db: sqlite, drizzle: db }), drizzle: db };
    h.captureOwnerScope = true;
    setSessionRouteLockImplementation(withSendToSessionLock);
    const name = 'quiet-checkout';
    const checkout = path.join(h.userDataDir!, '.cindy-worktrees', name);
    await mkdir(checkout, { recursive: true });
    await setWorktree(sessionId, {
      sessionId, name, path: checkout, baseRepo: h.userDataDir!, branch: `cindy/${name}`,
      sourceBranch: 'main', createdAt: new Date().toISOString(),
    }, undefined, { syncDb: false });
    sqlite.prepare('UPDATE sessions SET working_dir = ?, worktree_path = ? WHERE id = ?').run(checkout, checkout, sessionId);

    const registry = createTurnNotificationRegistry();
    registry.beginTurn(sessionId, {
      mode: 'silent', presetSilent: true,
      queuedInput: { origin: { kind: 'session', senderSessionId: 'dispatcher', displayText: 'quiet handoff' } },
      quietArchive: { startedAtMs: 1000, createdForSilentDispatch: true },
    });
    const attempt = registry.settleTurn(sessionId, 'done').quietArchiveAttempt!;
    expect(attempt.isCurrent()).toBe(true);
    const cancelDeferredQuietArchive = vi.fn((id: string) => registry.cancelDeferredQuietArchive(id));
    setSessionRuntimeCleanup(createSessionRuntimeCleanup({
      cancelDeferredQuietArchive,
      cancelPendingRemoteStart: () => {},
      discardWorkingDirectoryRecovery: () => {},
      clearDeferredCredentialSelection: () => {},
      broadcastSessionRuntimeProjection: async () => {},
      log: { debug() {} },
    }));
    if (change === 'attempt cancelled before commit') {
      h.requestRecycle.mockImplementationOnce(async () => {
        registry.cancelDeferredQuietArchive(sessionId);
      });
    }

    const permitRecycle = Promise.withResolvers<void>();
    const blocked = queueSessionWorktreeRecycle(() => permitRecycle.promise);
    const isWorktreeDirty = vi.spyOn(worktreeDirty, 'isWorktreeDirty').mockResolvedValue(false);
    const removeWorktree = vi.spyOn(worktreeManager, 'removeWorktreeForSession').mockResolvedValue(undefined);
    try {
      const archive = archiveQuietSilentTask(sessionId, 1000, null, undefined, attempt);
      if (status === 'active') {
        await expect(archive).rejects.toThrow('[PRECONDITION_FAILED] Worktree is busy or its recovery record could not be saved');
      } else {
        await archive;
      }

      expect(isWorktreeDirty).toHaveBeenCalledExactlyOnceWith(checkout);
      expect(sqlite.prepare('SELECT status FROM sessions WHERE id = ?').get(sessionId)).toEqual({ status });
      expect(cancelDeferredQuietArchive).toHaveBeenCalledTimes(status === 'archived' ? 1 : 0);
      expect(attempt.isCurrent()).toBe(false);
      if (change === 'user input after commit') h.lastUserActionAt = 1001;
      if (change === 'owner changed after commit') h.ownerGeneration += 1;

      permitRecycle.resolve();
      await queueSessionWorktreeRecycle(async () => {});
      expect(h.closeSession.mock.calls).toEqual(recycle ? [[sessionId]] : []);
      expect(removeWorktree.mock.calls.map(([id]) => id)).toEqual(recycle ? [sessionId] : []);
    } finally {
      permitRecycle.resolve();
      await blocked;
      await queueSessionWorktreeRecycle(async () => {});
      isWorktreeDirty.mockRestore();
      removeWorktree.mockRestore();
    }
  });

  it('patch-meta checks authorization before cancelling a held creation', async () => {
    const onAdmission = vi.fn();
    setSessionRuntimeCleanup(h.runtimeCleanup, onAdmission);
    const f = creationFixture(); let failure: unknown, denied: unknown;
    const opening = f.start().catch(error => { failure = error; });
    await vi.waitFor(() => expect(f.entered).toHaveLength(1), { interval: 1 });
    const terminal = patchSessionMetaInDb('codex-local', { status: 'deleted' }, {
      beforeWrite: () => { throw new Error('not authorized'); },
    }).catch(error => { denied = error; });
    try {
      await vi.waitFor(() => expect(String(denied)).toContain('not authorized'), { interval: 1, timeout: 100 });
      expect(onAdmission).not.toHaveBeenCalled();
      expect(failure).toBeUndefined();
      expect(h.runtimeCleanup).not.toHaveBeenCalled();
    } finally { f.holds.get('codex-local')!.resolve(); await Promise.all([opening, terminal]); }
    expect(failure).toBeUndefined();
  });

});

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

it('reads the next automatic run of a task unless its last turn explicitly notified', async () => {
  h.sqlite!.exec('CREATE TABLE schedules (id TEXT, status TEXT, manual INTEGER, target_session_id TEXT, next_fire_at INTEGER)');
  h.sqlite!.exec('CREATE TABLE schedule_runs (id TEXT, schedule_id TEXT, session_id TEXT, fired_at INTEGER, status TEXT, read_at INTEGER, pre_run_hook_result TEXT, error_msg TEXT, result_text TEXT, cost_attribution TEXT)');
  const bind = h.sqlite!.prepare('INSERT INTO schedules VALUES (?, ?, ?, ?, ?)');
  bind.run('soon', 'active', 0, 'codex-local', 5_000);
  bind.run('in-flight', 'active', 0, 'codex-local', null);
  bind.run('manual', 'active', 1, 'codex-local', 1_000);
  bind.run('paused', 'paused', 0, 'codex-local', 1_000);
  bind.run('elsewhere', 'active', 0, 'pi-local', 1_000);
  expect((await readSessionInboxFacts('codex-local'))?.autoRuns).toEqual([{ nextFireAt: 5_000 }, { nextFireAt: null }]);
  expect(await readSessionInboxFacts('cc-local')).not.toHaveProperty('autoRuns');
  h.sqlite!.prepare("INSERT INTO schedule_runs (id, schedule_id, session_id, fired_at, status, read_at) VALUES ('bad', 'soon', 'codex-local', 1, 'failed', 2)").run();
  expect(await readSessionInboxFacts('codex-local')).not.toHaveProperty('autoRuns');
  h.sqlite!.prepare("DELETE FROM schedule_runs").run();
  h.sqlite!.prepare("UPDATE sessions SET last_turn_inbox_policy = 'notify' WHERE id = 'codex-local'").run();
  expect(await readSessionInboxFacts('codex-local')).not.toHaveProperty('autoRuns');
});

it('reads several tasks together with the same facts as one by one', async () => {
  h.sqlite!.exec('CREATE TABLE schedules (id TEXT, status TEXT, manual INTEGER, target_session_id TEXT, next_fire_at INTEGER)');
  h.sqlite!.exec('CREATE TABLE schedule_runs (id TEXT, schedule_id TEXT, session_id TEXT, fired_at INTEGER, status TEXT, read_at INTEGER, pre_run_hook_result TEXT, error_msg TEXT, result_text TEXT, cost_attribution TEXT)');
  h.sqlite!.exec("INSERT INTO schedules VALUES ('a', 'active', 0, 'codex-local', 5000), ('b', 'active', 0, 'pi-local', 6000)");
  h.sqlite!.exec("UPDATE sessions SET last_turn_inbox_policy = 'notify' WHERE id = 'pi-local'");
  h.sqlite!.exec("UPDATE sessions SET snoozed_until = 9000000000000000 WHERE id = 'cc-local'");
  const ids = ['codex-local', 'cc-local', 'pi-local'];
  const absent = Array.from({ length: 400 }, (_, index) => `absent-${index}`);
  const together = await readSessionInboxFactsBatch([...absent, ...ids]);
  expect([...together.keys()].sort()).toEqual([...ids].sort());
  for (const id of ids) expect(together.get(id)).toEqual(await readSessionInboxFacts(id));
  expect(together.get('codex-local')?.autoRuns).toEqual([{ nextFireAt: 5_000 }]);
  expect(together.get('pi-local')).not.toHaveProperty('autoRuns');
  expect(together.get('cc-local')?.snoozedUntil).toBeNull();
  expect(await readSessionInboxFacts('absent-0')).toBeNull();
});

it('counts an unread teammate main conversation without counting its channel result', async () => {
  h.sqlite!.exec('CREATE TABLE schedules (id TEXT, status TEXT, manual INTEGER, target_session_id TEXT, next_fire_at INTEGER)');
  h.sqlite!.exec('CREATE TABLE schedule_runs (id TEXT, schedule_id TEXT, session_id TEXT, fired_at INTEGER, status TEXT, read_at INTEGER, pre_run_hook_result TEXT, error_msg TEXT, result_text TEXT, cost_attribution TEXT)');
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
  it('rechecks the task action right before each snooze write', async () => {
    const until = new Date(Date.now() + 3600000).toISOString();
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
    let modelGroupCurrentBinding: { currentSelection: typeof activeBinding.selection } | null = null;
    const projectModelGroupBinding = vi.fn(
      (_id: string, _target: { agentKind?: string | null; providerId?: string | null; model?: string | null; agentDeviceId?: string | null }) =>
        ({ modelGroupBinding: currentBinding, modelGroupCurrentBinding }),
    );
    const projection = createSessionRuntimeProjection({
      broadcastSessionPatched,
      projectModelGroupBinding,
    });
    const projector = createSessionRuntimeProjector({
      projectScheduledPreferences: projection.projectScheduledPreferences,
      runtimePluginsSelected: () => false,
      projectModelGroupBinding,
    });
    setSessionRuntimeProjector(projector);
    try {
      await projection.broadcastSessionRuntimeProjection(sessionId);
      expect(h.tapWindowBroadcast).toHaveBeenLastCalledWith('local-db:sessions:patched', {
        sessionId,
        patch: { modelGroupBinding: activeBinding, modelGroupCurrentBinding: null },
      });
      const row = await sessionQueries.selectSessionWithCount(getDbClient().drizzle, sessionId);
      const mapped = sessionToCamel(row!);
      expect(mapped.agentKind).toBe('acp');
      expect(mapped.runtimeEffective).toBeUndefined();
      expect(mapped.modelGroupBinding).toEqual(activeBinding);

      currentBinding = null;
      modelGroupCurrentBinding = { currentSelection: activeBinding.selection };
      await projection.broadcastSessionRuntimeProjection(sessionId);
      expect(h.tapWindowBroadcast).toHaveBeenLastCalledWith('local-db:sessions:patched', {
        sessionId,
        patch: { modelGroupBinding: null, modelGroupCurrentBinding },
      });
      expect(sessionToCamel(row!).modelGroupCurrentBinding).toEqual(modelGroupCurrentBinding);

      modelGroupCurrentBinding = null;
      await projection.broadcastSessionRuntimeProjection(sessionId);
      expect(h.tapWindowBroadcast).toHaveBeenLastCalledWith('local-db:sessions:patched', {
        sessionId,
        patch: { modelGroupBinding: null, modelGroupCurrentBinding: null },
      });
    } finally {
      setSessionRuntimeProjector(null);
    }
  });

  it('passes sdkSessionId to projectModelGroupBinding for both broadcast and row projection', async () => {
    const acpId = 'acp-legacy-native';
    const unstartedId = 'acp-unstarted';
    const ccId = 'cc-mapped-native';
    h.sqlite!.prepare(
      `INSERT INTO sessions (id, title, status, agent_kind, model, provider_id, sdk_session_id, created_at, updated_at)
       VALUES (?, 'ACP legacy', 'active', 'acp', 'default', 'acp-plugin:echo:echo', 'legacy-native', 1, 1),
              (?, 'ACP unstarted', 'active', 'acp', 'default', 'acp-plugin:echo:echo', NULL, 1, 1),
              (?, 'CC mapped', 'active', 'cc', 'claude-sonnet-5', 'openai', 'cc-native', 1, 1)`,
    ).run(acpId, unstartedId, ccId);
    const seen = new Map<string, string | null | undefined>();
    const projectModelGroupBinding = vi.fn(
      (id: string, target: { sdkSessionId?: string | null }) => {
        seen.set(id, target.sdkSessionId);
        return {
          modelGroupBinding: {
            selection: { type: 'route' as const, id: 'r-source' },
            routeName: 'Source',
            autoSwitch: true,
            currentAccountId: target.sdkSessionId ? 'default' : 'manual-b',
          },
          modelGroupCurrentBinding: null,
        };
      },
    );
    const projection = createSessionRuntimeProjection({
      broadcastSessionPatched,
      projectModelGroupBinding,
    });
    const projector = createSessionRuntimeProjector({
      projectScheduledPreferences: projection.projectScheduledPreferences,
      runtimePluginsSelected: () => false,
      projectModelGroupBinding,
    });
    setSessionRuntimeProjector(projector);
    try {
      await projection.broadcastSessionRuntimeProjection(acpId);
      expect(seen.get(acpId)).toBe('legacy-native');
      await projection.broadcastSessionRuntimeProjection(unstartedId);
      expect(seen.get(unstartedId)).toBeNull();
      await projection.broadcastSessionRuntimeProjection(ccId);
      expect(seen.get(ccId)).toBe('cc-native');

      seen.clear();
      const acpRow = await sessionQueries.selectSessionWithCount(getDbClient().drizzle, acpId);
      const unstartedRow = await sessionQueries.selectSessionWithCount(getDbClient().drizzle, unstartedId);
      const ccRow = await sessionQueries.selectSessionWithCount(getDbClient().drizzle, ccId);
      expect(sessionToCamel(acpRow!).modelGroupBinding?.currentAccountId).toBe('default');
      expect(sessionToCamel(unstartedRow!).modelGroupBinding?.currentAccountId).toBe('manual-b');
      sessionToCamel(ccRow!);
      expect(seen.get(ccId)).toBe('cc-native');
    } finally {
      setSessionRuntimeProjector(null);
    }
  });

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
    expect(switchRow?.fastMode).toBe(false);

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
    const serializedPatch = JSON.parse(
      JSON.stringify((lastBroadcast?.[1] as { patch: Record<string, unknown> }).patch),
    ) as Record<string, unknown>;
    expect(serializedPatch).toMatchObject(example.expectedPatch);
  });

  it('releases a removed account only when the user picks a model again', async () => {
    const baseline = { scopeId: 'sched-removed', agentKind: 'claude-code', agentDeviceId: null, model: 'claude-opus-5-5',
      providerId: 'anthropic', priorTaskAccounts: { anthropic: 'gone' }, effort: 'high', fastMode: false };
    h.sqlite!.prepare(
      `INSERT INTO sessions (id, title, status, agent_kind, model, provider_id, scheduled_model_baseline, created_at, updated_at)
       VALUES ('sched-removed', 'Removed account', 'active', 'cc', 'claude-opus-5-5', 'anthropic', ?, 1, 1)`,
    ).run(JSON.stringify(baseline));
    const releaseRemovedAccount = vi.fn((_previous: ScheduledModelBaseline, next: ScheduledModelBaseline) => ({ ...next, priorTaskAccounts: { anthropic: null } }));
    const update = createUpdateScheduledPreference({
      broadcastSessionRuntimeProjection: createSessionRuntimeProjection({ broadcastSessionPatched }).broadcastSessionRuntimeProjection,
      releaseRemovedAccount,
    });
    const saved = () => JSON.parse((h.sqlite!.prepare('SELECT scheduled_model_baseline AS value FROM sessions WHERE id = ?')
      .get('sched-removed') as { value: string }).value) as ScheduledModelBaseline;
    await update('sched-removed', { model: 'claude-opus-5-5', effort: 'low' });
    expect(releaseRemovedAccount).not.toHaveBeenCalled();
    expect(saved()).toEqual({ ...baseline, effort: 'low' });
    await update('sched-removed', { model: 'claude-sonnet-5-6', providerId: 'anthropic' }, undefined, true);
    expect(saved()).toMatchObject({ model: 'claude-sonnet-5-6', priorTaskAccounts: { anthropic: null } });
  });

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
        projectModelGroupSessionListBinding({ binding: bindingEntry, config, current, readTaskAccount: () => undefined }),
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

  it('normalizes numeric updatedAt timestamps to ISO strings in broadcastSessionPatched', () => {
    const ts = 1_786_500_050_000;
    broadcastSessionPatched('cc-local', { status: 'archived', updatedAt: ts });
    expect(h.tapWindowBroadcast).toHaveBeenLastCalledWith('local-db:sessions:patched', {
      sessionId: 'cc-local',
      patch: { status: 'archived', updatedAt: new Date(ts).toISOString() },
    });
  });

  it('does not forward saved scheduled ACP preference projections to the Agent Island while Codex is running', async () => {
    const sessionId = 'sched-island-codex-live';
    const savedAcpBaseline: ScheduledModelBaseline = {
      scopeId: 'sched-island-1',
      agentKind: 'acp',
      agentDeviceId: null,
      model: 'gemini-3-pro',
      providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
      effort: 'high',
      fastMode: false,
    };
    h.sqlite!.prepare(
      `INSERT INTO sessions (id, title, status, agent_kind, agent_device_id, model, provider_id, effort, fast_mode, scheduled_model_baseline, created_at, updated_at)
       VALUES (?, 'Scheduled Codex Run', 'active', 'codex', NULL, 'gpt-5.4', 'openai', 'high', 0, ?, 1, 1)`,
    ).run(sessionId, JSON.stringify(savedAcpBaseline));
    const notifyIslandMock = vi.mocked(notifyAgentIslandSessionPatch);
    notifyIslandMock.mockClear();

    const projection = createSessionRuntimeProjection({
      broadcastSessionPatched,
      notifyLiveRoute: notifyAgentIslandSessionPatch,
    });
    const updateScheduledPreference = createUpdateScheduledPreference({
      broadcastSessionRuntimeProjection: projection.broadcastSessionRuntimeProjection,
    });

    expect(await updateScheduledPreference(sessionId, { effort: 'low' })).toBe(true);
    expect(h.tapWindowBroadcast).toHaveBeenLastCalledWith('local-db:sessions:patched', {
      sessionId,
      patch: expect.objectContaining({
        agentKind: 'acp',
        providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
        effort: 'low',
      }),
    });
    expect(notifyIslandMock).not.toHaveBeenCalled();

    notifyIslandMock.mockClear();
    expect(await updateScheduledPreference(sessionId, null)).toBe(true);
    expect(notifyIslandMock).toHaveBeenCalledWith(
      sessionId,
      { agentKind: 'codex', providerId: 'openai' },
      expect.any(Function),
    );
  });

  it('forwards committed live route instead of projected scheduled baseline on switch and field persistence', async () => {
    const sessionId = 'sched-island-switch-commit';
    const savedAcpBaseline: ScheduledModelBaseline = {
      scopeId: 'sched-island-2',
      agentKind: 'acp',
      agentDeviceId: null,
      model: 'gemini-3-pro',
      providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
      effort: 'high',
      fastMode: false,
    };
    h.sqlite!.prepare(
      `INSERT INTO sessions (id, title, status, agent_kind, agent_device_id, model, provider_id, effort, fast_mode, scheduled_model_baseline, created_at, updated_at)
       VALUES (?, 'Scheduled Switch', 'active', 'cc', NULL, 'claude-sonnet-4-6', 'anthropic', 'high', 0, ?, 1, 1)`,
    ).run(sessionId, JSON.stringify(savedAcpBaseline));
    const notifyIslandMock = vi.mocked(notifyAgentIslandSessionPatch);
    notifyIslandMock.mockClear();

    await applyAgentSwitchToSessionRow(sessionId, {
      agentKind: 'codex',
      model: 'gpt-5.4',
      providerId: 'openai',
    });
    expect(notifyIslandMock).toHaveBeenCalledTimes(1);
    expect(notifyIslandMock).toHaveBeenCalledWith(
      sessionId,
      { agentKind: 'codex', providerId: 'openai' },
      expect.any(Function),
    );

    notifyIslandMock.mockClear();
    await persistSessionFields(sessionId, { effort: 'low' });
    expect(notifyIslandMock).not.toHaveBeenCalled();

    await persistSessionFields(sessionId, { providerId: 'codex-alt' });
    expect(notifyIslandMock).toHaveBeenCalledTimes(1);
    expect(notifyIslandMock).toHaveBeenCalledWith(
      sessionId,
      { providerId: 'codex-alt' },
      expect.any(Function),
    );
  });

  it('forwards restored ACP row route and active runtime override, but ignores deferred baselineOverride and raw broadcast patches', async () => {
    const acpSessionId = 'island-acp-restored';
    h.sqlite!.prepare(
      `INSERT INTO sessions (id, title, status, agent_kind, agent_device_id, model, provider_id, effort, fast_mode, scheduled_model_baseline, created_at, updated_at)
       VALUES (?, 'Restored AGY', 'active', 'acp', NULL, 'gemini-3-pro', 'acp-plugin:_root__cindy-antigravity-acp:agy', '', 0, NULL, 1, 1)`,
    ).run(acpSessionId);
    const builtinSessionId = 'island-builtin-override';
    h.sqlite!.prepare(
      `INSERT INTO sessions (id, title, status, agent_kind, agent_device_id, model, provider_id, effort, fast_mode, scheduled_model_baseline, created_at, updated_at)
       VALUES (?, 'Override Builtin', 'active', 'cc', NULL, 'claude-sonnet-4-6', 'anthropic', 'high', 0, NULL, 1, 1)`,
    ).run(builtinSessionId);

    const notifyIslandMock = vi.mocked(notifyAgentIslandSessionPatch);
    const projection = createSessionRuntimeProjection({
      broadcastSessionPatched,
      notifyLiveRoute: notifyAgentIslandSessionPatch,
    });

    notifyIslandMock.mockClear();
    broadcastSessionPatched(acpSessionId, {
      agentKind: 'acp',
      providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
    });
    expect(notifyIslandMock).not.toHaveBeenCalled();

    await projection.broadcastSessionRuntimeProjection(acpSessionId, undefined, { publishRowRoute: true });
    expect(notifyIslandMock).toHaveBeenCalledTimes(1);
    expect(notifyIslandMock).toHaveBeenCalledWith(
      acpSessionId,
      { agentKind: 'acp', providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy' },
      expect.any(Function),
    );

    notifyIslandMock.mockClear();
    await projection.broadcastSessionRuntimeProjection(builtinSessionId, {
      agentKind: 'codex',
      model: 'gpt-5.4',
      providerId: 'openai',
      effort: 'high',
      fastMode: false,
    });
    expect(notifyIslandMock).not.toHaveBeenCalled();

    clearSessionRuntimeControlState(builtinSessionId);
    acceptSessionRuntimeMutation({
      sessionId: builtinSessionId,
      source: 'fallback',
      deferred: false,
      profile: {
        agentKind: 'codex',
        model: 'gpt-5.4',
        providerId: 'openai',
        effort: 'high',
        fastMode: false,
      },
    });
    try {
      await projection.broadcastSessionRuntimeProjection(builtinSessionId);
      expect(notifyIslandMock).toHaveBeenCalledTimes(1);
      expect(notifyIslandMock).toHaveBeenCalledWith(
        builtinSessionId,
        { agentKind: 'codex', providerId: 'openai' },
        expect.any(Function),
      );
    } finally {
      clearSessionRuntimeControlState(builtinSessionId);
    }
  });
});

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
            didCreateSessionRow: false,
            didInjectOrcaInstructions: false,
            didInjectProjectContext: false,
          };
        },
        markOrcaRoleIfNeeded: async () => {},
        markKnownNonOrcaIfApplicable() {},
        sendWorkerReadyMessage: vi.fn(),
        notifyPluginSessionCreated: vi.fn(),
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

it('idle archive transaction guard rejects a task snoozed after the engine read', async () => {
  h.sqlite!.exec(`
    CREATE TABLE IF NOT EXISTS shared_task_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
      shared_task_id TEXT NOT NULL, session_id TEXT NOT NULL, revision INTEGER NOT NULL,
      kind TEXT NOT NULL, terminal INTEGER NOT NULL, snapshot TEXT, recorded_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS shared_task_events_revision_idx ON shared_task_events (shared_task_id, kind, revision);
    CREATE TABLE IF NOT EXISTS schedules (target_session_id TEXT, status TEXT);
    CREATE TABLE IF NOT EXISTS session_goals (session_id TEXT, status TEXT);
    CREATE TABLE IF NOT EXISTS agent_input_queue_snapshots (session_id TEXT, payload TEXT);
    CREATE TABLE IF NOT EXISTS im_bindings (target_session_id TEXT);
  `);
  h.sqlite!.prepare("UPDATE sessions SET status='active', last_activity_at=1, updated_at=1, snoozed_until=NULL, snoozed_at=NULL, user_send_at=50, source='desktop', pinned_at=NULL, hidden_at=NULL, worktree_path=NULL, remote_host_id=NULL, agent_device_id=NULL, orca_role=NULL, orca_remote_lead=NULL, active_turn_started_at=NULL, last_turn_ended_at=NULL WHERE id='codex-local'").run();
  Object.assign(h.client!, { tx: async (name: string, args: unknown) => runDbTransaction(h.sqlite!, { name, args }) });
  const future = Date.now() + 60_000;
  const readCandidate = (): ArchiveCandidateRow => ({
    ...(h.sqlite!.prepare(
      `SELECT id, status, updated_at AS updatedAt, last_activity_at AS lastActivityAt,
        pinned_at AS pinnedAt, snoozed_until AS snoozedUntil, snoozed_at AS snoozedAt,
        user_send_at AS userSendAt, hidden_at AS hiddenAt, source, worktree_path AS worktreePath,
        remote_host_id AS remoteHostId, agent_device_id AS agentDeviceId, orca_role AS orcaRole,
        orca_remote_lead AS orcaRemoteLead, active_turn_started_at AS activeTurnStartedAt,
        last_turn_ended_at AS lastTurnEndedAt
       FROM sessions WHERE id = 'codex-local'`,
    ).get() as Omit<ArchiveCandidateRow, 'automation' | 'goal' | 'shared' | 'queued' | 'attached'>),
    automation: 0, goal: 0, shared: 0, queued: 0, attached: 0,
  });
  const warnings: unknown[] = [];
  const engine = createTaskArchiveEngine({
    scope: () => 'owner-a:1',
    ownerId: () => 'owner-a',
    settings: () => ({ enabled: true, days: 7 }),
    restoredAt: () => ({}),
    countActive: async () => 1,
    list: async (afterId) => afterId ? [] : [readCandidate()],
    read: async () => {
      const captured = readCandidate();
      await patchSessionMetaInDb('codex-local', { snoozedUntil: new Date(future).toISOString() });
      return captured;
    },
    protection: () => ({ ready: true, viewed: new Set(), drafts: new Set(), remoteUnknown: false }),
    busy: () => false,
    waiting: () => false,
    pending: async () => false,
    withLock: async (_id, run) => run(),
    archive: async (id, cutoff, beforeWrite) => {
      const updated = await patchSessionMetaInDb(id, { status: 'archived' }, {
        routeLockHeld: true, beforeWrite, idleArchiveCutoff: cutoff,
      });
      return Date.parse(updated.updatedAt);
    },
    restore: async () => {},
    notice: () => {},
    now: () => Date.now(),
    warn: error => warnings.push(error),
    loadBotCreatedIds: async () => new Set(),
    isUserTakenOver: async () => false,
  });
  await engine.check(true);
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toMatchObject({ message: expect.stringContaining('Task is no longer idle') });
  expect(h.sqlite!.prepare("SELECT status, snoozed_until AS until, snoozed_at AS at FROM sessions WHERE id = 'codex-local'").get())
    .toEqual({ status: 'active', until: future, at: expect.any(Number) });
});
