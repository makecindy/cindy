import {
  followingDmThreads, projectDmThreadModels, readDmRootModel, recordDmThreadModelChoice, configureDmThreadModels,
  readBotRouteRows, releaseDmThreadPendingProfile,
} from '../../botDmThreadModelCore.js';
import { isHostClientMode, setHostClientMode } from '../../../host-client-mode.js';
import { applyBotReadStateUpdate, seedBotReadPositions, markBotReadPositions, pruneBotReadState as pruneHostBotReads } from '../../../maker-ipc/botReadStateStore';
import { listBotDelegationHistory } from '../../../maker-ipc/botDelegationHistory';
import { readBotResponsibilityScope } from '../../../maker-ipc/botTaskCreation';
import { emitSessionCreated } from '../sessionCreatedBroadcast.js';
import { createSessionExecutionResolver } from '../../../maker-ipc/sessionExecutionSelection';
import { setSessionOpeningModelAdmission, type SessionOpenBody } from '../../sessionOpening';
import { createDrizzleProxy } from '../../client/drizzleProxy';
import type { DbTransport } from '../../client/DbTransport';
import { getSelectedNewMakerRoute, setNewMakerDraftCache } from '../../../maker-host/newMakerDefaultsCache';
import { setModelVisibilityMirror } from '../../../maker-host/model-visibility-mirror';
import { setMainLocale } from '../../../i18n.desktop';
import Database from 'better-sqlite3';
import { createMessage } from '../messages';
import { projectStoredMessageContent, serializeMessageContent } from '../../mapper';
import { setSessionRestoreObserver } from '../../sessionRestoreRetention';
import { restoreArchivedTaskForSend } from '../../archivedTaskRestore';
import type { ProviderView } from '@cindy/model-providers';
import { createHash } from 'node:crypto';
import { createCompanionCloudHost } from '../../../companion-cloud/host';
import { materializeCompanion } from '../../../companion-cloud/materialize';
import { companionHomes, companionSnapshot } from '../../../companion-cloud/homes';
import { startCompanionCloud } from '../../../companion-cloud/runtime';
import { fakeApi, memoryState } from '../../../companion-cloud/__tests__/fakes';
import { COMPANION_MEMORY_PREFIX, createCompanionUploader } from '../../../companion-cloud/uploader';
import { directoryIdentity } from '../../../workspace-migration/tree';
import { requestWorkspaceMove, workspaceMoveStatus } from '../../../workspace-migration/service';
import {
  clearSessionPersistState, consumeLastAssistantPersistId, consumeLastTopLevelAssistantPersistId, drainPersistQueue, flushOrphanToolResults,
  getAssistantSamplingRuntimeId, markAssistantTurnCompleted, markAssistantTurnFailed, noteSessionAgentKind, onAssistantSamplingAccepted,
  onAssistantTextEvent, resetTurnPersistState, sealAssistantBlockForLateFinal,
} from '../../../messagePersistBroadcaster.desktop';
import { join, resolve } from 'node:path';
import { existsSync, mkdirSync, promises as fsPromises, readFileSync, rmSync, writeFileSync } from 'node:fs';
import fs from 'node:fs';

import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BOT_TEMPLATE_PRESET_IDENTITIES } from '../../../../shared/botTemplatePreset';
import * as previews from '../../../../shared/markdownPreviewText.js';
import { normalizeWorkingDirForStorage } from '../../../../shared/workingDir';
import { buildDefaultBotIdentity } from '../../../../shared/botProfileDefaults';
import { createBotModelRouteReconciler } from '../../../maker-ipc/botModelRouteReconciler';
import { configureBotModelSelectionCoordinator, createBotModelSelectionCoordinator } from '../../../maker-ipc/botModelSelectionCoordinator';
import { capabilitiesFollowingDefault, capabilitiesWithModelChain, modelSelectionPatch } from '../../../../renderer/features/bots/botModelChainPatch';
import { createBotSettingsAutosave, normalizeBotSettingsPayload, type BotAutosaveStatus } from '../../../../renderer/features/bots/botSettingsAutosave';
import { createScheduledModelScope, writeScheduledModelBaselineIfProfileCurrent, ScheduledModelSelectionBusyError, type ScheduledModelSelection } from '../../../maker-ipc/scheduledModelSelection';
import { acquireSendToSessionLock, withSendToSessionLock } from '../../../maker-ipc/sendToSessionLock';
import type { BotModelRoute } from '../../../../shared/botModelChain';
import type { AgentKind, EngineKind } from '@cindy/maker-core';
import { requireBuiltinAgentKind } from '../../../maker-host/engineKind';
import { createBotCapabilityService, type BotCapabilityUpdate } from '../../../maker-ipc/botCapabilityService';
import * as botProjectMode from '../../../maker-ipc/botProjectMode';
import { GroupToolAuthorizationError, registerGroupToolAuthority } from '../../../maker-ipc/botGroupToolAuthorization';
import { buildBotMcpCatalog } from '../../../maker-host/botMcpCatalog';
import { CustomMcpProvider } from '../../../mcp-integrations/custom-mcp-provider';
import type { McpProvider } from '@cindy/maker-core';
import type { CustomMcpConfig } from '../../../../shared/customMcp';
import { Session } from '@cindy/maker-core';
import { createXdtHelperMcpServer, type LiziMcpSessionContext } from '@cindy/mcps';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createBotDmThreadToolCallbacks } from '../../botDmThreadToolCore.js';
import { resolveHelperSurface } from '../../../mcp-integrations/helperSurface.js';
import { getCurrentDbClientSnapshot } from '../../client/current.js';
import { withSessionPermissionChange } from '../../../maker-ipc/sessionPermissionChange';
import { commitSessionPermissionModeWith } from '../../../maker-ipc/sessionPermissionSettings';
import { syncBotLinkedLanePermissions } from '../../../maker-ipc/botPermissionSync';
import { getMaker, getPluginRegistry, isBotToolsetAvailable } from '../../../maker-host/index';
import { getBuiltinMcpServerNames, refreshCustomMcpProviders, registerCustomMcpArrays, resetCustomMcpRegistry } from '../../../mcp-integrations/custom-mcp-registry.desktop';
import { isBotToolsetAvailableOnTarget } from '../../../../shared/botRemoteCapabilities';
import { resolveBotAllowedBuiltinPluginIds } from '../../../maker-host/plugins/types';
import { BlueBubblesIM } from '@cindy/im';
import { bindImRuntimeFixture } from '../../../im/__tests__/bindImRuntimeFixture.js';
import { wireIMessageOrchestrator } from '../../../im/imessage/adapter';
import * as botImConnectionStore from '../../../im/shared/botImConnectionStore';

import {
  botDelegations,
  botLifecycleEvents,
  botProfiles,
  botProfileVersions,
  botRuntimeSnapshots,
  botSessionLinks,
  messages,
  sessions,
} from '../../schema';

vi.mock('../sessionCreatedBroadcast.js', () => ({ emitSessionCreated: vi.fn(), emitSessionListChangedLocally: vi.fn() }));
vi.mock('electron-store', () => ({ default: class {
  private values = new Map<string, unknown>();
  get(key: string, fallback?: unknown) { return this.values.get(key) ?? fallback; }
  set(key: string | Record<string, unknown>, value?: unknown) {
    if (typeof key === 'string') this.values.set(key, value);
    else for (const [name, item] of Object.entries(key)) this.values.set(name, item);
  }
  delete(key: string) { this.values.delete(key); }
} }));
const pluginEngineViews = vi.hoisted(() => ({ list: null as null | (() => unknown[]) }));
vi.mock('../../../maker-ipc/pluginEnginesIpc.js', async importOriginal => {
  const real = await importOriginal<typeof import('../../../maker-ipc/pluginEnginesIpc.js')>();
  return {
    ...real,
    listPluginEngineViewsForAdmission: async (...args: Parameters<typeof real.listPluginEngineViewsForAdmission>) =>
      pluginEngineViews.list?.() ?? real.listPluginEngineViewsForAdmission(...args),
  };
});
vi.mock('../../../maker-ipc/appDefaultModelControl.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../../maker-ipc/appDefaultModelControl.js')>(),
  validateTaskModel: vi.fn(async () => true),
}));

const h = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const userDataDir = mkdtempSync(join(tmpdir(), 'cindy-bot-test-'));
  return ({
  userDataDir,
  dbReady: true,
  db: null as ReturnType<typeof drizzle> | null,
  sqlite: null as Database.Database | null,
  tx: null as null | ((name: string, args: unknown, assertCommit?: () => void) => Promise<unknown>),
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  nextSession: 0,
  worktrees: [] as Array<{
    sessionId: string;
    name: string;
    path: string;
    baseRepo: string;
    branch: string;
    sourceBranch: string;
    createdAt: string;
  }>,
  removeWorktree: vi.fn(async () => {
    h.worktrees = [];
  }),
  isSessionAlive: vi.fn(() => false),
  remove: vi.fn(async (_path: import('node:fs').PathLike, _options?: import('node:fs').RmOptions) => undefined),
  ensureGit: vi.fn(async () => undefined),
  closeSession: vi.fn(async () => undefined),
  getSession: vi.fn((_id?: string) => null as {
    capabilities?: { manualCompact?: { supported?: boolean } };
    isTurnRunning?: () => boolean;
    compactSession: (instructions?: string) => Promise<unknown>;
    setPermissionMode?: (mode: string) => Promise<void>;
  } | null),
  ensureDialogue: vi.fn((sessionId: string) => join(userDataDir, sessionId)),
  searchConversations: vi.fn(),
  requestRuntimeRefresh: vi.fn(),
  validateCapabilityAdditions: vi.fn(async (_update: BotCapabilityUpdate) => {}),
  toolsetsAvailable: false,
  customMcpConfigs: [] as CustomMcpConfig[],
  mcpProviders: [] as McpProvider[],
  providers: [] as ProviderView[],
  listProviders: vi.fn(async (): Promise<ProviderView[]> => h.providers),
  ownerScopeKey: 'owner-a:1',
  ownerBoundaryPending: false,
  showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] as string[] })),
});
});

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, default: { ...actual, rm: h.remove } };
});
vi.mock('../legacyTeammateAvatar.js', () => ({ migrateLegacyTeammateAvatar: async () => false }));
vi.mock('../../../agent-island/service.js', () => ({ getAgentIslandService: () => null }));
vi.mock('../../../maker-ipc/botDefaultProvisioning.js', () => ({
  provisionDefaultBot: vi.fn(), markDefaultBotOffered: vi.fn(),
  withDefaultBotProvisioningLock: async (_root: string, assertOwner: () => void, action: () => Promise<unknown>) => {
    assertOwner();
    return action();
  },
}));
vi.mock('electron', () => ({
  safeStorage: { isEncryptionAvailable: () => false },
  app: {
    getPath: vi.fn(() => h.userDataDir),
    getAppPath: () => resolve(__dirname, '../../../../..'),
  },
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      h.handlers.set(channel, handler);
    }),
  },
  BrowserWindow: {
    getAllWindows: vi.fn(() => []),
    fromWebContents: vi.fn(() => null),
  },
  dialog: { showOpenDialog: h.showOpenDialog },
}));
vi.mock('../../client/current', () => ({
  getCurrentDbClientSnapshot: (() => {
    let current: { key: string; userId: string; client: {
      readonly drizzle: typeof h.db;
      tx: (name: string, args: unknown, transferList?: unknown[], assertCommit?: () => void) => Promise<unknown>;
      query: (sql: string, params: unknown[]) => Promise<unknown[]>;
      queryOne: (sql: string, params: unknown[]) => Promise<unknown>;
    } } | null = null;
    return () => {
      if (!current || current.key !== h.ownerScopeKey) current = {
        key: h.ownerScopeKey,
        userId: h.ownerScopeKey.replace(/:\d+$/, ''),
        client: {
          get drizzle() { return h.db; },
          tx: (name, args, _transferList, assertCommit) => h.tx!(name, args, assertCommit),
          query: async (sql, params) => h.sqlite!.prepare(sql).all(...params),
          queryOne: async (sql, params) => h.sqlite!.prepare(sql).get(...params),
        },
      };
      return current;
    };
  })(),
  getDbClient: () => ({ drizzle: h.db, tx: h.tx, query: async (sql: string, params: unknown[]) => h.sqlite!.prepare(sql).all(...params) }),
  tryGetDbClient: () => h.dbReady ? ({ drizzle: h.db, tx: h.tx, query: async (sql: string, params: unknown[]) => h.sqlite!.prepare(sql).all(...params) }) : null,
}));
vi.mock('../../../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: vi.fn(),
}));
vi.mock('../../../sessionIds.js', () => ({
  resolveBusinessSessionId: () => `session-${++h.nextSession}`,
}));
vi.mock('../../dialogueWorkspace.js', () => ({
  ensureDialogueWorkspaceDir: h.ensureDialogue,
}));
vi.mock('../../../git-snapshot/projectGitBootstrap.js', () => ({
  ensureProjectGitInitialized: h.ensureGit,
}));
vi.mock('../../../maker-host/git-safety-settings-store.js', () => ({
  readGitSafetySettings: () => ({ mode: 'all-projects', autoSnapshotEnabled: true, autoInitProjectGit: true }),
}));
vi.mock('../../../maker-host/custom-mcp-store.desktop.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../maker-host/custom-mcp-store.desktop.js')>(),
  listCustomMcpServers: async () => h.customMcpConfigs,
}));
vi.mock('../../../maker-host/createDesktopProviderService.js', () => ({
  getDesktopProviderService: () => ({ listProviders: h.listProviders }),
}));
vi.mock('../../../maker-host/index.js', () => ({
  validateBotCapabilityAdditions: h.validateCapabilityAdditions,
  getMaker: () => ({ getSession: h.getSession, listAgentSkills: async () => ({ skills: [{ name: 'release-check', description: 'Release checklist', enabled: true }] }) }),
  getPluginRegistry: () => ({
    getPlugins: () => ['memory', 'xdt_helper', 'calendar', 'lsp'].map((id) => ({ id, name: id, description: id })),
    getEnableState: async () => ({ effectiveEnabled: true }),
  }),
  isBotToolsetAvailable: () => h.toolsetsAvailable,
  getMakerIfReady: () => ({
    listAvailableAgents: () => ['claude-code', 'codex', 'pi'],
    isSessionAlive: h.isSessionAlive,
    closeSession: h.closeSession,
    getSession: h.getSession,
  }),
}));
vi.mock('../../../worktree/index.js', () => ({
  WorktreeManager: {
    createWorktree: vi.fn(),
    getForSession: vi.fn(
      (sessionId: string) => h.worktrees.find((meta) => meta.sessionId === sessionId) ?? null,
    ),
    listAll: vi.fn(() => h.worktrees),
    removeWorktreeForSession: h.removeWorktree,
  },
  restoreWorktreeForSession: vi.fn(async () => ({ ok: false, reason: 'gone' })),
  worktreeStore: {
    set: vi.fn(async () => undefined),
    del: vi.fn(),
  },
}));
vi.mock('../../../maker-ipc/botRemoteWorkspaceService.js', () => ({
  createRemoteBotWorktree: vi.fn(),
  inspectRemoteBotWorktree: vi.fn(),
  removeRemoteBotWorktree: vi.fn(),
}));
vi.mock('../../conversationSearch.js', () => ({
  searchConversations: h.searchConversations,
}));
vi.mock('../../../maker-ipc/botRuntimeEpochRefreshSignal.js', () => ({
  requestBotRuntimeEpochRefresh: h.requestRuntimeRefresh,
}));
vi.mock('../../../appSessionState.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../appSessionState.js')>();
  return {
    ...actual,
    activeOwnerScopeKey: () => h.ownerScopeKey,
    getActiveDataOwnerPushStamp: () => ({
      dataOwnerId: h.ownerScopeKey.replace(/:\d+$/, ''),
      ownerGeneration: Number(/:(\d+)$/.exec(h.ownerScopeKey)?.[1] ?? 0),
    }),
    isAppSessionBoundaryPending: () => h.ownerBoundaryPending,
    ownerScopedUserDataPath: (...parts: string[]) => join(h.userDataDir, createHash('sha256').update(h.ownerScopeKey).digest('hex'), ...parts),
  };
});
vi.mock('../../../assistantSamplingSettlement.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../assistantSamplingSettlement.js')>();
  return { ...actual, assistantSamplingSettlements: actual.createAssistantSamplingSettlementStore(
    () => join(h.userDataDir, 'sampling-settlements', createHash('sha256').update(h.ownerScopeKey).digest('hex')),
  ) };
});

import {
  archiveBotChannelLanes,
  createBotCanonicalSession,
  ensureBotChannelLaneSession,
  ensureBotGroupLaneSession,
  findBotChannelLaneSession,
  registerBotIpc,
  createBotProfile,
  setBotProfileAvatar,
  updateBotProfile as updateStoredBotProfile,
  getBotRemoteResourceSource,
  listBotRemoteResourceSources,
  prepareImportedBotInvitation,
  reconcileBotProfileFolder,
} from '../bots';
import { tx as runWorkerTx } from '../../worker/opHandlers/tx.js';
import * as modelSettings from '../../../maker-host/bot-model-chain-settings-store.js';
import * as teammateProjects from '../../../scheduler-host/ownTeammateProject.js';
import * as appSessionState from '../../../appSessionState.js';
import * as currentDb from '../../client/current.js';
import { prepareBotWorkspaceRuntime } from '../../../maker-ipc/botWorkspaceRuntime.js';
import { assertTrustedAppRendererEvent } from '../../../security/trustedAppRenderer.js';
import { runDeviceLinkInvokeContext } from '../../../device-link/invoke-context.js';
import {
  hydrateBotProfileRuntime,
  markBotProfileRuntimeApplied,
  markBotProfileRuntimeFailed,
} from '../../../maker-ipc/botProfileRuntime';
import { botRuntimeRefreshNeedsReplacement } from '../../../maker-ipc/botCompactRuntimeRefresh';
import { createBotDirectMessageService } from '../../../maker-ipc/botDirectMessageService';
import { configureBotCanonicalReplacementCoordinator } from '../../../maker-ipc/botCanonicalReplacementCoordinator';
import type { MakerSessionCreateOpts } from '../../../maker-ipc/sessionRequest';
import { readRemoteBotSessionAccess } from '../botRemoteSessionAccess';
import { assertRemoteBotInvocationAllowed, projectRemoteSessionResult, projectRemoteBotPush } from '../../../device-link/remoteBotSessionBoundary';
import { listBotSkillsForSession, saveBotSkillForSession } from '../../../maker-ipc/botSkillService';
import { provisionDefaultBot } from '../../../maker-ipc/botDefaultProvisioning';
import { resolveSafe } from '../../../cindy-media/blobStore.desktop';

function testSha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function createDb(filename = ':memory:'): void {
  const sqlite = new Database(filename);
  sqlite.pragma('foreign_keys = ON');
  if (filename !== ':memory:') sqlite.pragma('journal_mode = WAL');
  sqlite.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY NOT NULL,
      title TEXT NOT NULL DEFAULT 'New Maker',
      title_source TEXT,
      im_channel TEXT,
      working_dir TEXT,
      project_dir TEXT,
      workspace_kind TEXT NOT NULL DEFAULT 'project',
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
      plan_mode_enabled INTEGER NOT NULL DEFAULT 0,
      cleared_at INTEGER,
      pinned_at INTEGER, snoozed_until INTEGER, snoozed_at INTEGER, archived_at INTEGER, inbox_handled_at INTEGER,
      hidden_at INTEGER,
      notifications_muted INTEGER NOT NULL DEFAULT 0,
      summary TEXT,
      provider_id TEXT,
      user_send_at INTEGER,
      last_activity_at INTEGER,
      agent_kind TEXT NOT NULL DEFAULT 'cc',
      orca_role TEXT,
      parent_session_id TEXT,
      forked_at_message_id TEXT,
      worktree_path TEXT,
      extra_dirs TEXT NOT NULL DEFAULT '[]',
      writable_dirs TEXT NOT NULL DEFAULT '[]',
      remote_host_id TEXT,
      agent_device_id TEXT,
      orca_remote_lead TEXT,
      created_by_session TEXT,
      source TEXT NOT NULL DEFAULT 'desktop',
      side_chat_promoted INTEGER NOT NULL DEFAULT 0,
      side_chat_close_pending INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      feishu_open_id TEXT,
      feishu_bot_app_id TEXT,
      used_project_context INTEGER NOT NULL DEFAULT 0,
      one_m INTEGER NOT NULL DEFAULT 0,
      codex_history_has_product_prompt INTEGER,
      codex_plan_json TEXT,
      im_bot_context_id TEXT,
      im_user_id TEXT,
      im_default_route TEXT,
      active_turn_started_at INTEGER,
      active_turn_pid INTEGER,
      last_turn_ended_at INTEGER,
      last_turn_inbox_policy TEXT,
      list_preview TEXT,
      list_preview_role TEXT,
      list_message_count INTEGER
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY NOT NULL,
      client_id TEXT NOT NULL,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      tool_use_id TEXT,
      agent_meta TEXT,
      agent_kind TEXT,
      created_at INTEGER NOT NULL,
      rewind_at INTEGER
    );
    CREATE TABLE agent_input_queue_snapshots (
      session_id TEXT PRIMARY KEY NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      payload TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX uniq_messages_session_client ON messages(session_id, client_id);
    CREATE INDEX idx_messages_session_created ON messages(session_id, created_at);
    CREATE TABLE bot_profiles (
      id TEXT PRIMARY KEY NOT NULL,
      display_name TEXT NOT NULL,
      description TEXT DEFAULT '' NOT NULL,
      avatar TEXT DEFAULT '🤖' NOT NULL,
      avatar_color TEXT DEFAULT 'violet' NOT NULL,
      status TEXT DEFAULT 'active' NOT NULL,
      hidden_at INTEGER,
      pinned_at INTEGER,
      attention_reason TEXT,
      attention_at INTEGER,
      current_version INTEGER DEFAULT 1 NOT NULL,
      canonical_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE bot_profile_versions (
      id TEXT PRIMARY KEY NOT NULL,
      bot_id TEXT NOT NULL REFERENCES bot_profiles(id) ON DELETE CASCADE,
      version INTEGER NOT NULL,
      identity_source TEXT DEFAULT '' NOT NULL,
      capabilities_json TEXT DEFAULT '{}' NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX uniq_bot_profile_versions_bot_version
      ON bot_profile_versions(bot_id, version);
    CREATE TABLE bot_session_links (
      id TEXT PRIMARY KEY NOT NULL,
      bot_id TEXT NOT NULL REFERENCES bot_profiles(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      profile_version INTEGER DEFAULT 1 NOT NULL,
      role TEXT NOT NULL,
      route_key TEXT,
      created_at INTEGER NOT NULL,
      archived_at INTEGER
    );
    CREATE UNIQUE INDEX uniq_bot_session_links_session ON bot_session_links(session_id);
    CREATE UNIQUE INDEX uniq_bot_session_links_canonical_per_bot
      ON bot_session_links(bot_id) WHERE role = 'canonical';
    CREATE TABLE bot_runtime_snapshots (
      id TEXT PRIMARY KEY NOT NULL,
      bot_id TEXT NOT NULL REFERENCES bot_profiles(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      profile_version INTEGER NOT NULL,
      agent_kind TEXT NOT NULL,
      working_dir TEXT NOT NULL,
      memory_scope_key TEXT,
      configured_json TEXT DEFAULT '{}' NOT NULL,
      resolved_json TEXT DEFAULT '{}' NOT NULL,
      status TEXT NOT NULL,
      prepared_at INTEGER DEFAULT 0 NOT NULL,
      applied_at INTEGER,
      failed_at INTEGER,
      failure_json TEXT
    );
    CREATE TABLE bot_lifecycle_events (
      id TEXT PRIMARY KEY NOT NULL,
      bot_id TEXT NOT NULL REFERENCES bot_profiles(id) ON DELETE CASCADE,
      session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
      event_type TEXT NOT NULL,
      payload_json TEXT DEFAULT '{}' NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE bot_direct_message_threads (
      id TEXT PRIMARY KEY,
      bot_a_id TEXT NOT NULL,
      bot_b_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      close_reason TEXT,
      message_count INTEGER NOT NULL DEFAULT 0,
      max_messages INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      blocked_until INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      closed_at INTEGER
    );
    CREATE TABLE bot_direct_messages (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      sender_bot_id TEXT NOT NULL,
      recipient_bot_id TEXT NOT NULL,
      sender_session_id TEXT,
      recipient_session_id TEXT,
      delivery_status TEXT NOT NULL DEFAULT 'pending',
      sender_name TEXT,
      recipient_name TEXT,
      bridge_session_id TEXT,
      content TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE(thread_id, sequence)
    );
    CREATE TABLE bot_delegations (
      id TEXT PRIMARY KEY NOT NULL,
      requesting_bot_id TEXT NOT NULL REFERENCES bot_profiles(id) ON DELETE CASCADE,
      target_bot_id TEXT REFERENCES bot_profiles(id) ON DELETE CASCADE,
      parent_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
      child_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
      objective TEXT NOT NULL,
      context_refs_json TEXT DEFAULT '[]' NOT NULL,
      artifact_refs_json TEXT DEFAULT '[]' NOT NULL,
      permission_snapshot_json TEXT DEFAULT '{}' NOT NULL,
      group_task_posts_json TEXT DEFAULT '{}' NOT NULL,
      lineage_json TEXT DEFAULT '[]' NOT NULL,
      target_profile_version INTEGER,
      depth INTEGER DEFAULT 1 NOT NULL,
      budget_tokens INTEGER,
      tokens_used INTEGER DEFAULT 0 NOT NULL,
      status TEXT DEFAULT 'queued' NOT NULL,
      result_summary TEXT,
      output_artifacts_json TEXT DEFAULT '[]' NOT NULL,
      pending_interaction_json TEXT,
      last_error TEXT,
      run_sequence INTEGER DEFAULT 1 NOT NULL,
      created_at INTEGER NOT NULL,
      accepted_at INTEGER,
      completed_at INTEGER,
      completion_delivered_at INTEGER,
      updated_at INTEGER NOT NULL
    );
  `);
  sqlite.exec(readFileSync(resolve(__dirname, '../../../../../drizzle/0070_woozy_harpoon.sql'), 'utf8'));
  attachFixtureDatabase(sqlite);
}

function attachFixtureDatabase(sqlite: Database.Database): void {
  h.sqlite = sqlite;
  const rawDb = drizzle(sqlite, {
    schema: {
      sessions,
      botProfiles,
      botProfileVersions,
      botDelegations,
      botSessionLinks,
      botRuntimeSnapshots,
      botLifecycleEvents,
      messages,
    },
  });
  h.db = rawDb;
  h.tx = async (name, args, assertCommit) => runWorkerTx(sqlite, { name: name as never, args } as never, assertCommit);
}

async function invoke(channel: string, body: unknown): Promise<any> {
  const handler = h.handlers.get(channel);
  if (!handler) throw new Error(`${channel} handler not registered`);
  return handler({}, body);
}
const capabilityDeps = {
  getMaker, getPluginRegistry, isBotToolsetAvailable,
  resolveBotAgentKind: async (): Promise<AgentKind | null> => 'pi',
  listMcpServers: async ({ agentKind, remoteHostId }: { agentKind: EngineKind; remoteHostId?: string }) => buildBotMcpCatalog({
    agentKind: requireBuiltinAgentKind(agentKind, 'teammate tools'), remoteHostId, providers: h.mcpProviders, builtinNames: getBuiltinMcpServerNames(),
    customServers: h.customMcpConfigs.map((config) => ({ ...config, updatedAt: 1 })),
  }),
};
const { list: findBotCapabilities, select: selectBotCapability } = createBotCapabilityService(capabilityDeps);

beforeEach(async () => {
  setSessionRestoreObserver(null);
  h.dbReady = true;
  setSessionOpeningModelAdmission(async body => body);
  setModelVisibilityMirror({}, { fallback: true });
  h.toolsetsAvailable = false;
  h.validateCapabilityAdditions.mockReset().mockResolvedValue(undefined);
  h.customMcpConfigs = [{ id: 'shared-docs', name: 'Shared Docs', transport: 'http', url: 'https://example.invalid/private', headers: { Authorization: 'FAKE_SECRET' } }];
  h.mcpProviders = [
    { name: 'cindy_helper', toClaudeSdkConfig: () => ({ type: 'sdk' }) },
    new CustomMcpProvider(h.customMcpConfigs[0]!, () => null),
  ];
  resetCustomMcpRegistry();
  registerCustomMcpArrays(h.mcpProviders);
  vi.clearAllMocks();
  h.listProviders.mockReset().mockImplementation(async () => h.providers);
  vi.mocked(provisionDefaultBot).mockReset();
  h.remove.mockImplementation(async (...args) => {
    const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    await fs.rm(...args);
  });
  h.handlers.clear();
  h.nextSession = 0;
  h.providers = [{
    id: 'xd', connected: true, source: 'builtin', agents: ['pi'], access: { kind: 'managed' },
    auth: { method: 'managed' },
    routing: { pi: { upstream: 'https://example.invalid', authStrategy: 'gateway-key' } },
    models: { pi: ['z-ai/glm-5.3-flash', 'auto'].map(id => ({ id, efforts: ['high'], defaultEffort: 'high',
      newSessionDefault: ['pi'], supportsImageInput: true })) },
  }] as ProviderView[];
  h.worktrees = [];
  h.isSessionAlive.mockReturnValue(false);
  h.ensureGit.mockResolvedValue(undefined);
  h.closeSession.mockClear();
  h.getSession.mockReset();
  h.getSession.mockReturnValue(null);
  h.ownerScopeKey = 'owner-a:1';
  setNewMakerDraftCache({ selectedRoute: { harness: 'pi', providerId: 'xd', model: 'z-ai/glm-5.3-flash', effort: 'high', fastMode: false }, lastByVendor: {}, effortByModel: {}, fastModeByModel: {} }, h.ownerScopeKey);
  h.ownerBoundaryPending = false;
  h.searchConversations.mockResolvedValue({
    query: '',
    results: [],
    vectorUsed: false,
    vectorSkipReason: null,
    poolCapped: false,
  });
  configureBotCanonicalReplacementCoordinator(async (_sessionId, operation) => operation());
  configureBotModelSelectionCoordinator(async (_sessionIds, operation) => operation());
  h.sqlite?.close();
  createDb();
  registerBotIpc();
  await invoke('local-db:bots:create', {
    id: 'bot-1',
    name: 'Release Bot',
    avatar: '🤖',
    capabilities: {
      harness: 'pi',
      model: 'grok-4.5',
      permissions: 'trusted',
    },
  });
});

it('rejects an incomplete config sync list through the registered skill IPC without changing display reads', async () => {
  const list = h.handlers.get('local-db:bots:skills:list')!;
  const syncList = h.handlers.get('local-db:bots:skills:list-for-sync')!;
  const dir = appSessionState.ownerScopedUserDataPath('bots', 'bot-1', 'disabled-skills');
  const readdir = fsPromises.readdir;
  const fault = vi.spyOn(fsPromises, 'readdir').mockImplementation(async (directory, options) => {
    if (directory === dir) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return readdir(directory, options);
  });
  try {
    await expect(list({}, 'bot-1')).resolves.toEqual([]);
    await expect(syncList({}, 'bot-1')).rejects.toThrow('Could not list personal skills');
  } finally { fault.mockRestore(); }
});

describe('Bot project ownership IPC', () => {
  const workspace = () => join(h.userDataDir, 'owners', testSha256(h.ownerScopeKey), 'bots', 'bot-1', 'workspace');

  it('returns only ownership, including stopped profiles, without loading routes or provisioning', async () => {
    const root = vi.spyOn(appSessionState, 'ownerScopedUserDataPath').mockImplementation((...parts: string[]) =>
      join(h.userDataDir, 'owners', testSha256(h.ownerScopeKey), ...parts));
    try {
      h.sqlite!.prepare("UPDATE bot_profile_versions SET capabilities_json = '{' WHERE bot_id = ?").run('bot-1');
      vi.mocked(provisionDefaultBot).mockClear();
      await expect(invoke('local-db:bots:owns-project', workspace())).resolves.toBe(true);
      h.sqlite!.prepare("UPDATE bot_profiles SET status = 'paused' WHERE id = ?").run('bot-1');
      await expect(invoke('local-db:bots:owns-project', workspace())).resolves.toBe(true);
      await expect(invoke('local-db:bots:owns-project', '/ordinary/project')).resolves.toBe(false);
      await expect(invoke('local-db:bots:owns-project', join(h.userDataDir, 'owners', 'other-owner', 'bots', 'bot-1', 'workspace'))).resolves.toBe(false);
      h.sqlite!.prepare('DELETE FROM bot_profiles WHERE id = ?').run('bot-1');
      await expect(invoke('local-db:bots:owns-project', workspace())).resolves.toBe(false);
      expect(provisionDefaultBot).not.toHaveBeenCalled();
    } finally { root.mockRestore(); }
  });

  it('rejects untrusted senders, invalid input and account transitions', async () => {
    vi.mocked(assertTrustedAppRendererEvent).mockImplementationOnce(() => { throw new Error('untrusted'); });
    await expect(invoke('local-db:bots:owns-project', workspace())).rejects.toThrow('untrusted');
    await expect(invoke('local-db:bots:owns-project', null)).rejects.toThrow('INVALID_PARAMS');
    h.ownerBoundaryPending = true;
    await expect(invoke('local-db:bots:owns-project', workspace())).rejects.toThrow('PRECONDITION_FAILED');
    h.ownerBoundaryPending = false;
    const read = vi.spyOn(teammateProjects, 'ownTeammateProjectState');
    try {
      read.mockImplementationOnce(async () => { h.ownerScopeKey = 'owner-b:2'; return 'active'; });
      await expect(invoke('local-db:bots:owns-project', workspace())).rejects.toThrow('PRECONDITION_FAILED');
    } finally { read.mockRestore(); }
  });

  it('reports a read failure without exposing local paths or pretending the project is unowned', async () => {
    const read = vi.spyOn(teammateProjects, 'ownTeammateProjectState');
    try {
      read.mockRejectedValueOnce(new Error('/private/account/db.sqlite: unavailable'));
      await expect(invoke('local-db:bots:owns-project', workspace())).rejects.toThrow('Could not check Bot project ownership');
    } finally { read.mockRestore(); }
  });
});

describe('Bot global model restore IPC', () => {
  it('checks the sender before clearing settings', async () => {
    const reset = vi.spyOn(modelSettings, 'resetBotModelChainSettings');
    vi.mocked(assertTrustedAppRendererEvent).mockImplementationOnce(() => { throw new Error('untrusted'); });
    try {
      await expect(invoke('local-db:bots:model-chain-settings-reset', undefined)).rejects.toThrow('untrusted');
      expect(reset).not.toHaveBeenCalled();
    } finally { reset.mockRestore(); }
  });

  it('returns the resolved state and sanitizes filesystem failures', async () => {
    const reset = vi.spyOn(modelSettings, 'resetBotModelChainSettings');
    try {
      reset.mockResolvedValueOnce({ value: { modelChain: [] }, defaults: { modelChain: [] }, isCustomized: false, customizedKeys: [] });
      await expect(invoke('local-db:bots:model-chain-settings-reset', undefined)).resolves.toEqual({ modelChain: [], isCustomized: false });
      reset.mockRejectedValueOnce(new Error('/private/account/settings.json: denied'));
      await expect(invoke('local-db:bots:model-chain-settings-reset', undefined)).rejects.toThrow('Could not restore Bot model defaults');
    } finally { reset.mockRestore(); }
  });

  it('rejects an account transition before clearing settings', async () => {
    const reset = vi.spyOn(modelSettings, 'resetBotModelChainSettings');
    try {
      h.ownerBoundaryPending = true;
      await expect(invoke('local-db:bots:model-chain-settings-reset', undefined)).rejects.toThrow('PRECONDITION_FAILED');
      expect(reset).not.toHaveBeenCalled();
    } finally { reset.mockRestore(); }
  });
});

describe('Bot canonical Session lifecycle', () => {
  it('persists the latest model after an unconfirmed settings save finally completes', async () => {
    const original = await invoke('local-db:bots:get', 'bot-1');
    let baseline = normalizeBotSettingsPayload(original, original.name);
    const route = { ...baseline.capabilities.modelChain[0]!, model: 'first-choice' };
    const selection = (model: string) => ({ ...baseline, capabilities: { ...baseline.capabilities,
      ...route, model, modelChain: [{ ...route, model }], modelChainOverride: [{ ...route, model }],
      modelOverride: { model, providerId: route.providerId, effort: route.effort, fastMode: route.fastMode } } });
    let draft = selection(route.model);
    let version = original.currentVersion;
    let entered!: () => void;
    const hostEntered = new Promise<void>(resolve => { entered = resolve; });
    let release!: () => void;
    const hostGate = new Promise<void>(resolve => { release = resolve; });
    configureBotModelSelectionCoordinator(async (_ids, operation) => {
      entered();
      await hostGate;
      return operation();
    });
    let confirmed!: () => void;
    const latestConfirmed = new Promise<void>(resolve => { confirmed = resolve; });
    const statuses: BotAutosaveStatus[] = [];
    const save = createBotSettingsAutosave({ readBaseline: () => baseline, readPayload: () => draft,
      commit: async payload => {
        const saved = await invoke('local-db:bots:update', {
          id: 'bot-1', capabilities: payload.capabilities, acceptSavedModelSelectionVersion: version,
        });
        version = saved.currentVersion;
        baseline = normalizeBotSettingsPayload(saved, saved.name);
        if (saved.capabilities.model === 'latest-choice') confirmed();
      },
      onStatusChange: status => statuses.push(status),
    });
    vi.useFakeTimers();
    try {
      const firstWait = save.flush();
      await hostEntered;
      await vi.advanceTimersByTimeAsync(30_000);
      await firstWait;
      expect(statuses).toEqual(['saving', 'error']);
      expect((await invoke('local-db:bots:get', 'bot-1')).currentVersion).toBe(original.currentVersion);
      draft = selection('latest-choice');
      save.schedule('model');
      await vi.advanceTimersByTimeAsync(0);
      release();
      await latestConfirmed;
      await vi.advanceTimersByTimeAsync(0);
      expect(statuses.filter(status => status === 'saved')).toHaveLength(1);
      expect(save.isDirty()).toBe(false);
      const reread = await invoke('local-db:bots:get', 'bot-1');
      expect(reread.capabilities.modelChain).toEqual([{ ...route, model: 'latest-choice' }]);
      expect(reread.currentVersion).toBe(original.currentVersion + 2);
    } finally {
      release();
      save.cancel();
      configureBotModelSelectionCoordinator(async (_ids, operation) => operation());
      vi.useRealTimers();
    }
  });

  it('reads the stored 代输入 and follow-by-scheduler choices back into the settings profile', async () => {
    expect((await invoke('local-db:bots:get', 'bot-1')).capabilities).not.toHaveProperty('inputHandoff');
    await invoke('local-db:bots:update', { id: 'bot-1', capabilities: { inputHandoff: false, allowSchedulerFollow: true } });
    expect((await invoke('local-db:bots:get', 'bot-1')).capabilities).toMatchObject({ inputHandoff: false, allowSchedulerFollow: true });
    await invoke('local-db:bots:update', { id: 'bot-1', capabilities: { inputHandoff: true, allowSchedulerFollow: false } });
    const reset = (await invoke('local-db:bots:get', 'bot-1')).capabilities;
    expect(reset.inputHandoff).not.toBe(false);
    expect(reset.allowSchedulerFollow).not.toBe(true);
  });

  it.each(['inherit', 'allowlist'])('omits retired toolsets from the %s companion settings and discovery', async (mode) => {
    const row = h.sqlite!.prepare('SELECT capabilities_json FROM bot_profile_versions WHERE bot_id = ? AND version = 1')
      .get('bot-1') as { capabilities_json: string };
    const config = { ...JSON.parse(row.capabilities_json), toolCapabilityVersion: 1,
      toolsetMode: mode, toolsets: ['ios-simulator', 'docs', 'missing-tool'], permissions: 'ask' };
    h.sqlite!.prepare('UPDATE bot_profile_versions SET capabilities_json = ? WHERE bot_id = ? AND version = 1')
      .run(JSON.stringify(config), 'bot-1');
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 1,
    });
    const profile = await invoke('local-db:bots:get', 'bot-1');
    expect(profile.capabilities).toMatchObject({ toolsetMode: mode, toolsets: ['docs', 'missing-tool'], permissions: 'ask' });
    const remote = await (await import('../bots')).getBotRemoteSettingsSource('bot-1');
    expect(remote).toMatchObject({ toolsets: ['docs', 'missing-tool'], permissions: 'ask' });
    const result = await createBotCapabilityService(capabilityDeps).list({
      callerSessionId: created.session.id, kind: 'toolset',
    });
    expect(result.ok).toBe(true);
    expect(JSON.stringify(result)).not.toContain('ios-simulator');
    expect(result).toMatchObject({ capabilities: expect.arrayContaining([
      expect.objectContaining({ id: 'missing-tool', available: false, joined: true }),
    ]) });
    expect(JSON.parse((h.sqlite!.prepare('SELECT capabilities_json FROM bot_profile_versions WHERE bot_id = ? AND version = 1')
      .get('bot-1') as { capabilities_json: string }).capabilities_json)).toEqual(config);
  });


  it.each(['../bot', 'Bot', 'a:b', 'con', 'aux', 'lpt1'])('rejects nonportable new companion ID %s before persistence', async (id) => {
    await expect(invoke('local-db:bots:create', { id, name: 'Unsafe ID' })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect(h.sqlite!.prepare('SELECT COUNT(*) AS count FROM bot_profiles').get()).toEqual({ count: 1 });
  });

  it.each(['Bot-1', 'bot/1'])('rejects a new ID whose home aliases legacy profile %s', async (legacyId) => {
    h.sqlite!.pragma('foreign_keys = OFF');
    h.sqlite!.prepare("UPDATE bot_profiles SET id = ? WHERE id = 'bot-1'").run(legacyId);
    await expect(invoke('local-db:bots:create', { id: 'bot-1', name: 'Alias' })).rejects.toMatchObject({ code: 'ALREADY_EXISTS' });
    h.sqlite!.pragma('foreign_keys = ON');
  });

  it.each(['hidden', 'archived'])('keeps %s companion tasks accessible by ID and live pushes while omitting default lists and companion resources', async (state) => {
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 1,
    });
    const id = created.session.id;
    expect(await readRemoteBotSessionAccess(id)).toBe('visible');
    await expect(assertRemoteBotInvocationAllowed([id])).resolves.toBeUndefined();
    expect(await projectRemoteSessionResult('local-db:sessions:get', created.session)).toEqual(created.session);
    if (state === 'hidden') h.sqlite!.prepare("UPDATE bot_profiles SET hidden_at = 1 WHERE id = 'bot-1'").run();
    else h.sqlite!.prepare("UPDATE bot_profiles SET status = 'archived' WHERE id = 'bot-1'").run();
    expect(await readRemoteBotSessionAccess(id)).toBe('background');
    await expect(assertRemoteBotInvocationAllowed([id])).resolves.toBeUndefined();
    await expect(assertRemoteBotInvocationAllowed([{ sessionId: id }])).resolves.toBeUndefined();
    expect(await projectRemoteSessionResult('local-db:sessions:get', created.session)).toEqual(created.session);
    expect(await projectRemoteSessionResult('local-db:sessions:list', [created.session])).toEqual([]);
    expect(await projectRemoteSessionResult('maker:list-active', [{ sessionId: id }])).toEqual([]);
    const reply = { sessionId: id, content: 'task reply' };
    expect(await projectRemoteBotPush(reply)).toEqual(reply);
    expect(await projectRemoteBotPush(created.session, 'local-db:sessions:created')).toEqual(created.session);
    await expect(assertRemoteBotInvocationAllowed(['bot-1'], 'local-db:bots:get')).rejects.toThrow('[NOT_FOUND]');
    const cachedResource = { ref: { id: 'bot-1', kind: 'bot' }, revision: id, display: { title: 'private name' } };
    await expect(projectRemoteSessionResult('maker:remote-resources:get', cachedResource)).rejects.toThrow('[NOT_FOUND]');
    expect(await projectRemoteSessionResult('maker:remote-resources:list', { items: [cachedResource], revision: id })).toEqual({ items: [], revision: '' });
    expect(await invoke('local-db:bots:get', 'bot-1')).toMatchObject({ id: 'bot-1' });
  });

  it('projects canonical remote identity without exposing profile instructions or runtime snapshots', async () => {
    const created = await invoke('local-db:bots:create', {
      id: 'remote-writer', name: 'Writer', identitySource: 'Private background',
      capabilities: { permissions: 'auto', userContextSource: 'Private user context' },
    });
    const canonical = await invoke('local-db:bots:create-canonical-session', {
      botId: created.id, expectedCanonicalSessionId: null, expectedProfileVersion: 1,
    });
    const source = await getBotRemoteResourceSource(created.id);
    expect(source).toMatchObject({ id: created.id, name: 'Writer', canonicalSessionId: canonical.session.id });
    expect(JSON.stringify(source)).not.toContain('Private');
    expect(source).not.toHaveProperty('capabilities');
    expect(source).not.toHaveProperty('sessions');
    expect((await listBotRemoteResourceSources()).map((row) => row.id)).toContain(created.id);
    const unset = { snoozedUntil: null, snoozedAt: null, userSendAt: null };
    expect(source?.inboxSnooze).toEqual(unset);
    h.sqlite!.prepare('UPDATE sessions SET snoozed_until = 3000, snoozed_at = 1000, user_send_at = 2000 WHERE id = ?').run(canonical.session.id);
    const snoozed = { snoozedUntil: new Date(3000).toISOString(), snoozedAt: new Date(1000).toISOString(), userSendAt: new Date(2000).toISOString() };
    expect((await getBotRemoteResourceSource(created.id))?.inboxSnooze).toEqual(snoozed);
    expect((await invoke('local-db:bots:get', created.id)).inboxSnooze).toEqual(snoozed);
    await createMessage(canonical.session.id, { clientId: 'from-a-task', role: 'user', content: 'Please get a decision', createdAt: 5000 });
    expect((await getBotRemoteResourceSource(created.id))?.inboxSnooze).toEqual({ ...snoozed, userSendAt: new Date(5000).toISOString() });
    expect((await invoke('local-db:bots:get', created.id)).inboxSnooze.userSendAt).toBe(new Date(5000).toISOString());
    await createMessage(canonical.session.id, { clientId: 'streamed-reply', role: 'assistant', content: 'Decision ready', createdAt: 6000 });
    h.sqlite!.prepare('UPDATE sessions SET snoozed_at = 7000, snoozed_until = 12000, active_turn_started_at = 5500, last_turn_ended_at = 8000 WHERE id = ?').run(canonical.session.id);
    expect((await getBotRemoteResourceSource(created.id))?.inboxSnooze?.userSendAt).toBe(new Date(8000).toISOString());
    expect((await invoke('local-db:bots:get', created.id)).inboxSnooze.userSendAt).toBe(new Date(8000).toISOString());
    h.sqlite!.prepare('UPDATE sessions SET active_turn_started_at = 9000, last_turn_ended_at = 10000 WHERE id = ?').run(canonical.session.id);
    expect((await getBotRemoteResourceSource(created.id))?.inboxSnooze?.userSendAt).toBe(new Date(6000).toISOString());
    const bare = await invoke('local-db:bots:create', { id: 'no-chat-yet', name: 'Quiet', identitySource: '', capabilities: { permissions: 'auto' } });
    expect(await getBotRemoteResourceSource(bare.id)).not.toHaveProperty('inboxSnooze');
    h.sqlite!.prepare('UPDATE bot_profiles SET hidden_at = 1 WHERE id = ?').run(created.id);
    expect((await listBotRemoteResourceSources()).map((row) => row.id)).not.toContain(created.id);
  });

  it.each(['high', ''])('persists a shared model location and saved effort %j in the canonical session', async effort => {
    const route = { harness: 'codex', model: 'gpt-6-astra', providerId: 'openai',
      agentDeviceId: 'share:test-account', effort, fastMode: false };
    h.sqlite!.prepare('UPDATE bot_profile_versions SET capabilities_json = ? WHERE bot_id = ? AND version = 1')
      .run(JSON.stringify({ modelChainOverride: [route] }), 'bot-1');
    const canonical = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 1,
    });
    expect(h.sqlite!.prepare('SELECT agent_device_id, model, provider_id, effort FROM sessions WHERE id = ?')
      .get(canonical.session.id)).toEqual({ agent_device_id: route.agentDeviceId,
        model: route.model, provider_id: route.providerId, effort });
  });

  it('opens and resumes an unregistered V2 main chat in the workspace containing its rules', async () => {
    const botId = 'bot-1';
    h.ownerScopeKey = 'v2-main-chat-workspace:1';
    const workspace = appSessionState.ownerScopedUserDataPath('bots', botId, 'workspace');
    await fsPromises.mkdir(workspace, { recursive: true });
    await fsPromises.writeFile(join(workspace, 'AGENTS.md'), 'hand-off rule marker');
    h.sqlite!.exec('CREATE TABLE recent_workdirs (path TEXT PRIMARY KEY, last_used_at INTEGER NOT NULL)');
    h.sqlite!.prepare("UPDATE bot_profile_versions SET capabilities_json = json_set(capabilities_json, '$.projectMode', json('true')) WHERE bot_id = ?")
      .run(botId);
    const client = vi.spyOn(currentDb, 'tryGetDbClient').mockReturnValue(currentDb.getDbClient());
    try {
      const { session } = await invoke('local-db:bots:create-canonical-session', {
        botId, expectedCanonicalSessionId: null, expectedProfileVersion: 1,
      });
      expect(session).toMatchObject({
        workingDir: normalizeWorkingDirForStorage(workspace), workspaceKind: 'dialogue', projectDir: null,
      });
      expect(readFileSync(join(session.workingDir, 'AGENTS.md'), 'utf8')).toBe('hand-off rule marker');

      const oldDir = join(h.userDataDir, 'dialogues', session.id);
      h.sqlite!.prepare('UPDATE sessions SET working_dir = ? WHERE id = ?').run(oldDir, session.id);
      const resumed = { ...session, workingDir: oldDir };
      await prepareBotWorkspaceRuntime(resumed);
      expect(resumed).toMatchObject({ workingDir: workspace, workspaceKind: 'dialogue', projectDir: undefined });
      expect(readFileSync(join(resumed.workingDir, 'AGENTS.md'), 'utf8')).toBe('hand-off rule marker');
      expect(h.sqlite!.prepare('SELECT working_dir, workspace_kind, project_dir FROM sessions WHERE id = ?').get(session.id))
        .toEqual({ working_dir: workspace, workspace_kind: 'dialogue', project_dir: null });
      expect(h.sqlite!.prepare('SELECT path FROM recent_workdirs').all()).toEqual([]);
    } finally {
      client.mockRestore();
    }
  });

  it('creates the first canonical task on Codex when only its subscription is connected', async () => {
    h.providers = [{
      id: 'openai', source: 'builtin', connected: true, agents: ['codex'],
      auth: { method: 'oauth' },
      access: { kind: 'subscription', product: 'ChatGPT' },
      routing: { codex: { upstream: 'https://example.invalid', authStrategy: 'oauth-passthrough' } },
      models: { codex: [{ id: 'gpt-5.6-sol', mode: 'chat', status: 'active', efforts: ['medium'], defaultEffort: 'medium' }] },
    }] as ProviderView[];
    setNewMakerDraftCache({ selectedRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5.6-sol', effort: 'medium', fastMode: false }, lastByVendor: {}, effortByModel: {}, fastModeByModel: {} }, h.ownerScopeKey);
    const created = await invoke('local-db:bots:create', { id: 'codex-only', name: 'Codex Bot' });
    const canonical = await invoke('local-db:bots:create-canonical-session', {
      botId: created.id, expectedCanonicalSessionId: created.canonicalSessionId ?? null,
      expectedProfileVersion: 1,
    });
    const row = h.sqlite!.prepare('SELECT agent_kind, model, provider_id, effort FROM sessions WHERE id = ?')
      .get(canonical.session.id);
    expect(row).toMatchObject({ agent_kind: 'codex', model: 'gpt-5.6-sol', provider_id: 'openai', effort: 'medium' });
  });

  it('uses the official Bot defaults when created without renderer capabilities', async () => {
    await invoke('local-db:bots:create', {
      id: 'bot-defaults',
      name: 'Default Bot',
    });

    const row = h.sqlite!
      .prepare('SELECT capabilities_json FROM bot_profile_versions WHERE bot_id = ? AND version = 1')
      .get('bot-defaults') as { capabilities_json: string };
    const capabilities = JSON.parse(row.capabilities_json) as {
      modelChain?: Array<Record<string, unknown>>;
      skills?: unknown[];
      toolsets?: unknown[];
      mcpServers?: unknown[];
    };

    expect(capabilities.modelChain?.[0]).toMatchObject({
      harness: 'pi',
      model: 'auto',
      providerId: 'xd',
      effort: 'high',
    });
    expect(capabilities).toMatchObject({ toolCapabilityVersion: 1, toolsetMode: 'inherit', mcpMode: 'inherit' });
    expect(capabilities.skills).toEqual([]);
    expect(capabilities.toolsets).toEqual([]);
    expect(capabilities.mcpServers).toEqual([]);
  });

  it.each(['available', 'implicit', 'disconnected', 'deleted'])('checks the Desktop invitation selection at submission: %s', async state => {
    const control = await import('../../../maker-ipc/appDefaultModelControl.js');
    const real = await vi.importActual<typeof control>('../../../maker-ipc/appDefaultModelControl.js');
    vi.mocked(control.validateTaskModel).mockImplementation(real.validateTaskModel);
    try {
      const route: BotModelRoute = { harness: 'pi', providerId: state === 'implicit' ? null : 'xd', model: 'z-ai/glm-5.3-flash', effort: 'high', fastMode: false };
      if (state === 'disconnected') h.providers[0]!.connected = false;
      if (state === 'deleted') h.providers = [];
      const before = h.sqlite!.prepare('SELECT id FROM bot_profiles').all();
      const creating = invoke('local-db:bots:create', { id: 'desktop-selected', name: 'Selected', prepareInvitation: true,
        capabilities: { modelChainOverride: [route] } });
      if ((state === 'available' || state === 'implicit')) await expect(creating).resolves.toMatchObject({ id: 'desktop-selected' });
      else {
        await expect(creating).rejects.toThrow('Model route unavailable');
        expect(h.sqlite!.prepare('SELECT id FROM bot_profiles').all()).toEqual(before);
      }
    } finally { vi.mocked(control.validateTaskModel).mockResolvedValue(true); }
  });

  it('persists each teammate Claude source through profile reload and canonical session creation', async () => {
    const model = 'claude-sonnet';
    const max = 'anthropic-sub-12345678';
    for (const [id, providerId] of [['team-bot', 'anthropic'], ['max-bot', max]]) {
      const bot = await invoke('local-db:bots:create', { id, name: id });
      const route = { harness: 'claude', providerId, model, effort: '', fastMode: false };
      await invoke('local-db:bots:update', { id, capabilities: { modelChainOverride: [route] } });
      const reopened = await invoke('local-db:bots:get', id);
      expect(reopened.capabilities.modelChainOverride).toEqual([route]);
      const result = await invoke('local-db:bots:create-canonical-session', {
        botId: id, expectedCanonicalSessionId: bot.canonicalSessionId ?? null,
        expectedProfileVersion: reopened.currentVersion,
      });
      expect(h.sqlite!.prepare('SELECT provider_id, model FROM sessions WHERE id = ?').get(result.session.id))
        .toEqual({ provider_id: providerId, model });
    }
  });

  it.each(['available', 'implicit', 'disconnected', 'deleted'])('validates the primary route before Desktop settings persist: %s', async state => {
    await invoke('local-db:bots:create', { id: 'desktop-settings', name: 'Settings' });
    const before = h.sqlite!.prepare("SELECT * FROM bot_profile_versions WHERE bot_id = 'desktop-settings'").all();
    const control = await import('../../../maker-ipc/appDefaultModelControl.js');
    const real = await vi.importActual<typeof control>('../../../maker-ipc/appDefaultModelControl.js');
    vi.mocked(control.validateTaskModel).mockImplementation(real.validateTaskModel);
    try {
      const route: BotModelRoute = { harness: 'pi', providerId: state === 'implicit' ? null : 'xd', model: 'z-ai/glm-5.3-flash', effort: 'high', fastMode: false };
      if (state === 'disconnected') h.providers[0]!.connected = false;
      if (state === 'deleted') h.providers = [];
      const modelChainOverride = [route, { ...route, model: 'stale-backup' }];
      const saving = invoke('local-db:bots:update', { id: 'desktop-settings', capabilities: { modelChainOverride } });
      if (state === 'available' || state === 'implicit') {
        await expect(saving).resolves.toMatchObject({ capabilities: { modelChainOverride: [route] } });
      } else {
        await expect(saving).rejects.toThrow('Model route unavailable');
        expect(h.sqlite!.prepare("SELECT * FROM bot_profile_versions WHERE bot_id = 'desktop-settings'").all()).toEqual(before);
        await expect(invoke('local-db:bots:update', { id: 'desktop-settings', name: 'Renamed' }))
          .resolves.toMatchObject({ name: 'Renamed' });
      }
    } finally { vi.mocked(control.validateTaskModel).mockResolvedValue(true); }
  });

  it('allows following a global default model group when the group is usable despite a stale saved fallback', async () => {
    await invoke('local-db:bots:create', { id: 'filo-group-follow', name: 'Filo' });
    const control = await import('../../../maker-ipc/appDefaultModelControl.js');
    const real = await vi.importActual<typeof control>('../../../maker-ipc/appDefaultModelControl.js');
    vi.mocked(control.validateTaskModel).mockImplementation(real.validateTaskModel);
    const staleDefault: BotModelRoute = {
      harness: 'pi', providerId: 'xd', model: 'z-ai/glm-5.3-flash', effort: 'high', fastMode: false, modelGroup: 'buddy-default-group',
    };
    const livePick: BotModelRoute = {
      harness: 'pi', providerId: 'xd', model: 'live-group-model', effort: 'high', fastMode: false, modelGroup: 'buddy-default-group',
    };
    try {
      await invoke('local-db:bots:model-chain-settings-set', { modelChain: [staleDefault] });
      h.providers[0]!.connected = false;
      real.configureTaskModelGroupPreview(async (groupId) => (groupId === 'buddy-default-group' ? livePick : null));
      await expect(invoke('local-db:bots:update', {
        id: 'filo-group-follow',
        capabilities: { modelChainOverride: null, modelOverride: null, modelChain: [staleDefault] },
      })).resolves.toMatchObject({ capabilities: { modelChainOverride: null } });

      real.configureTaskModelGroupPreview(async () => null);
      await expect(invoke('local-db:bots:update', {
        id: 'filo-group-follow',
        capabilities: { modelChainOverride: [staleDefault] },
      })).rejects.toThrow('Model route unavailable');
    } finally {
      real.configureTaskModelGroupPreview(null);
      vi.mocked(control.validateTaskModel).mockResolvedValue(true);
      await invoke('local-db:bots:model-chain-settings-reset', undefined);
    }
  });

  it('validates a legacy location-only selection before persisting settings', async () => {
    const route = { harness: 'codex', model: 'gpt-6-astra', providerId: 'openai', effort: 'high', fastMode: false };
    h.sqlite!.prepare('UPDATE bot_profile_versions SET capabilities_json = ? WHERE bot_id = ? AND version = 1')
      .run(JSON.stringify(route), 'bot-1');
    const before = h.sqlite!.prepare("SELECT * FROM bot_profile_versions WHERE bot_id = 'bot-1'").all();
    const control = await import('../../../maker-ipc/appDefaultModelControl.js');
    vi.mocked(control.validateTaskModel).mockClear().mockResolvedValue(false);
    try {
      await expect(invoke('local-db:bots:update', {
        id: 'bot-1', capabilities: { agentDeviceId: 'share:unavailable-location' },
      })).rejects.toThrow('Model route unavailable');
      expect(control.validateTaskModel).toHaveBeenCalledWith({ ...route, agentDeviceId: 'share:unavailable-location' });
      expect(h.sqlite!.prepare("SELECT * FROM bot_profile_versions WHERE bot_id = 'bot-1'").all()).toEqual(before);
    } finally { vi.mocked(control.validateTaskModel).mockResolvedValue(true); }
  });

  it.each(['rename', 'skills'])('allows legacy chain-only profile maintenance with an unavailable provider: %s', async edit => {
    const id = 'legacy-chain-only';
    await invoke('local-db:bots:create', { id, name: 'Legacy' });
    const route: BotModelRoute = { harness: 'pi', providerId: 'deleted-provider', model: 'legacy-model', effort: 'high', fastMode: false };
    h.sqlite!.prepare('UPDATE bot_profile_versions SET capabilities_json = ? WHERE bot_id = ?')
      .run(JSON.stringify({ modelChain: [route] }), id);
    const control = await import('../../../maker-ipc/appDefaultModelControl.js');
    vi.mocked(control.validateTaskModel).mockClear().mockResolvedValue(false);
    try {
      const patch = edit === 'rename' ? { name: 'Renamed legacy' } : { skills: ['legacy-skill'] };
      const saved = await invoke('local-db:bots:update', { id, ...patch });
      expect(saved.capabilities.modelChain).toEqual([route]);
      if (edit === 'rename') expect(saved.name).toBe('Renamed legacy');
      else expect(saved.skills).toEqual(['legacy-skill']);
      expect(control.validateTaskModel).not.toHaveBeenCalled();
      await expect(invoke('local-db:bots:update', { id, capabilities: {
        modelChainOverride: [{ ...route, model: 'another-unavailable-model' }],
      } })).rejects.toThrow('Model route unavailable');
      expect(control.validateTaskModel).toHaveBeenCalled();
    } finally { vi.mocked(control.validateTaskModel).mockResolvedValue(true); }
  });

  it('preserves explicit creation selections under the new capability contract', async () => {
    const created = await invoke('local-db:bots:create', {
      id: 'selected-bot', name: 'Selected Bot',
      capabilities: { toolsetMode: 'allowlist', toolsets: [], permissions: 'ask' },
    });
    expect(created.capabilities).toMatchObject({ toolsetMode: 'allowlist', toolsets: [], mcpMode: 'inherit', permissions: 'ask' });
    const row = h.sqlite!.prepare('SELECT capabilities_json FROM bot_profile_versions WHERE bot_id = ? AND version = 1').get('selected-bot') as { capabilities_json: string };
    expect(JSON.parse(row.capabilities_json)).toMatchObject({ toolCapabilityVersion: 1, toolsetMode: 'allowlist' });
  });

  it('persists only bounded welcome hints, not caller-supplied progress or profile identity', async () => {
    const created = await invoke('local-db:bots:create', {
      id: 'bot-context', name: 'Context Bot', prepareInvitation: true,
      welcomeContext: { projects: ['Puzzle Studio'], tasks: ['Build a game editor'], automations: [], extra: 'discard' },
      capabilities: { invitation: { stage: 'ready', welcomeContext: { projects: ['injected'] } } },
    });
    const row = h.sqlite!.prepare('SELECT identity_source, capabilities_json FROM bot_profile_versions WHERE bot_id = ? AND version = 1').get('bot-context') as { identity_source: string; capabilities_json: string };
    const config = JSON.parse(row.capabilities_json);
    expect(config.invitation).toMatchObject({ stage: 'skills', welcomeContext: { projects: ['Puzzle Studio'], tasks: ['Build a game editor'], automations: [] } });
    expect(config.invitation.welcomeContext.extra).toBeUndefined();
    expect(row.identity_source).not.toContain('Puzzle Studio');
    expect(created.invitation.welcomeContext).toBeUndefined();
  });

  it.each(['zh-CN', 'zh-TW', 'en', 'ja', 'ko'])(
    'persists explicit %s for default provisioning before Main locale synchronization',
    async (locale) => {
      setMainLocale('en');
      vi.mocked(provisionDefaultBot).mockImplementationOnce(async input => { await input.create(); });
      await invoke('local-db:bots:list', { locale });
      const row = h.sqlite!.prepare('SELECT capabilities_json FROM bot_profile_versions WHERE bot_id = ? AND version = 1').get('cindy-default') as { capabilities_json: string };
      expect(JSON.parse(row.capabilities_json).invitation.locale).toBe(locale);
    },
  );

  it.each(['zh-CN', 'zh-TW', 'en', 'ja', 'ko'])(
    'persists explicit %s for manual creation before Main locale synchronization',
    async (locale) => {
      setMainLocale('en');
      await invoke('local-db:bots:create', { id: 'locale-bot', name: 'Locale test', prepareInvitation: true, locale });
      const row = h.sqlite!.prepare('SELECT capabilities_json FROM bot_profile_versions WHERE bot_id = ? AND version = 1').get('locale-bot') as { capabilities_json: string };
      expect(JSON.parse(row.capabilities_json).invitation.locale).toBe(locale);
    },
  );

  it.each([undefined, 'unsupported', 'system', { locale: 'ja' }])(
    'keeps legacy or invalid locale requests on the Main fallback: %j',
    async (locale) => {
      setMainLocale('en');
      await invoke('local-db:bots:create', { id: 'locale-bot', name: 'Locale test', prepareInvitation: true, locale });
      const row = h.sqlite!.prepare('SELECT capabilities_json FROM bot_profile_versions WHERE bot_id = ? AND version = 1').get('locale-bot') as { capabilities_json: string };
      expect(JSON.parse(row.capabilities_json).invitation.locale).toBe('en');
    },
  );

  it('passes the cached background into first-time default Cindy provisioning', async () => {
    vi.mocked(provisionDefaultBot).mockImplementationOnce(async input => { await input.create(); });
    const welcomeContext = { projects: ['Puzzle Studio'], tasks: [], automations: ['Daily issue triage'] };
    await invoke('local-db:bots:list', { welcomeContext });
    const row = h.sqlite!.prepare('SELECT capabilities_json FROM bot_profile_versions WHERE bot_id = ? AND version = 1').get('cindy-default') as { capabilities_json: string };
    expect(JSON.parse(row.capabilities_json).invitation.welcomeContext).toEqual(welcomeContext);
  });

  it('accepts a legacy welcome request without forging an assistant message', async () => {
    const created = await invoke('local-db:bots:create', {
      id: 'bot-welcome',
      name: 'Welcome Bot',
      welcomeMessage: '你好，我已经准备好了。',
    });
    expect(created.invitation).toBeDefined();
    expect(h.sqlite!.prepare('SELECT content FROM messages WHERE client_id = ?')
      .get('bot-welcome:bot-welcome')).toBeUndefined();
  });

  it('does not project a created profile across an owner switch during the database write', async () => {
    const runTx = h.tx!;
    h.tx = async (name, args) => {
      const result = await runTx(name, args);
      h.ownerScopeKey = 'owner-b:2';
      return result;
    };

    await expect(
      invoke('local-db:bots:create', {
        id: 'bot-owner-switch',
        name: 'Owner A Bot',
        templateId: 'cindy',
      }),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  });

  it.each(['profile', 'skills', 'avatar', 'welcome', 'failed'])('keeps initial invitation %s preparation from racing with profile edits', async (stage) => {
    h.sqlite!.prepare('UPDATE bot_profile_versions SET capabilities_json = ? WHERE bot_id = ?')
      .run(JSON.stringify({ invitation: { id: 'invite-1', stage } }), 'bot-1');
    await expect(invoke('local-db:bots:update', { id: 'bot-1', name: 'New name' }))
      .rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(h.sqlite!.prepare('SELECT display_name AS name, current_version FROM bot_profiles WHERE id = ?').get('bot-1'))
      .toEqual({ name: 'Release Bot', current_version: 1 });
  });

  it('captures live sampling ownership on mirror rows and retires it when the native runtime closes', async () => {
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 1,
    });
    const sessionId = created.session.id;
    noteSessionAgentKind(sessionId, 'codex');
    const runtimeId = getAssistantSamplingRuntimeId(sessionId)!;
    await createMessage(sessionId, { clientId: 'unconfirmed', role: 'assistant', content: 'uncertain',
      agentMeta: { samplingAttemptPending: { runtimeId } } });
    const host = createCompanionCloudHost({ deliverToCanonical: async () => ({ ok: true }),
      ensureCanonicalSession: async () => sessionId, rebuildContext: async () => 'rebuilt', listDevices: async () => [],
    });
    expect(await host.latestRows(sessionId, 200)).toContainEqual(expect.objectContaining({ clientId: 'unconfirmed', samplingRuntimeId: runtimeId }));
    clearSessionPersistState(sessionId);
    expect(await host.rowsAfter(sessionId, { createdAt: 0, id: '' }, 200)).toContainEqual(expect.objectContaining({
      clientId: 'unconfirmed', samplingRuntimeId: null, agentMeta: JSON.stringify({ samplingAttemptPending: { runtimeId } }),
    }));
  });

  it.each([false, true])('blocks mirror progress until durable settlement replay succeeds (existing cursor=%s)', async existingCursor => {
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 1,
    });
    const sessionId = created.session.id;
    await createMessage(sessionId, { clientId: 'accepted-retry', role: 'assistant', content: 'Accepted answer', createdAt: 1000,
      agentMeta: { samplingAttemptPending: { runtimeId: 'retired' } } });
    await createMessage(sessionId, { clientId: 'later-input', role: 'user', content: 'Later input', createdAt: 20 * 60_000 });
    const { assistantSamplingSettlements } = await import('../../../assistantSamplingSettlement.js');
    assistantSamplingSettlements.put({ sessionId, persistId: 'accepted-retry', patch: { samplingAttemptPending: false } });
    clearSessionPersistState(sessionId);
    const messageApi = await import('../messages.js');
    const patch = vi.spyOn(messageApi, 'patchMessageAgentMetaWithResult').mockRejectedValue(new Error('transient SQLite failure'));
    const { createCompanionMirror } = await import('../../../companion-cloud/mirror.js');
    const { memoryState, fakeApi } = await import('../../../companion-cloud/__tests__/fakes.js');
    const { state } = memoryState();
    state.update('bot-1', 'actor', entry => {
      entry.roomId = 'room';
      if (existingCursor) entry.mirror = { sessionId, createdAt: 0, id: '' };
    });
    const { api, calls } = fakeApi(() => ({ messages: [] }));
    const host = createCompanionCloudHost({ deliverToCanonical: async () => ({ ok: true }),
      ensureCanonicalSession: async () => sessionId, rebuildContext: async () => 'rebuilt', listDevices: async () => [],
    });
    const mirror = createCompanionMirror({ api, state, humanActorId: () => 'human', canonicalSession: async () => sessionId,
      rowsAfter: host.rowsAfter, latestRows: host.latestRows });
    const before = structuredClone(state.bot('bot-1'));
    try {
      await expect(mirror.syncBot('bot-1', 'actor', 'Bot', { drain: true })).rejects.toThrow('COMPANION_STILL_CHANGING');
      expect(state.bot('bot-1')).toEqual(before);
      expect(calls).toEqual([]);
      expect(assistantSamplingSettlements.list(sessionId)).toHaveLength(1);
    } finally { patch.mockRestore(); }
    await mirror.syncBot('bot-1', 'actor', 'Bot', { drain: true });
    await mirror.syncBot('bot-1', 'actor', 'Bot', { drain: true });
    const imported = calls.filter(call => call.route.endsWith('/import')).flatMap(call =>
      (call.data as { messages: Array<{ content: Array<{ text?: string }> }> }).messages);
    expect(imported.filter(message => message.content.some(part => part.text === 'Accepted answer'))).toHaveLength(1);
    expect(assistantSamplingSettlements.list(sessionId)).toEqual([]);
    expect(state.bot('bot-1')?.mirror?.createdAt).toBe(20 * 60_000);
  });

  describe('cloud take-over of a copy whose first meeting never finished', () => {
    const stored = () => JSON.parse(h.sqlite!.prepare(
      'SELECT v.capabilities_json AS json FROM bot_profile_versions v JOIN bot_profiles p ON p.id = v.bot_id AND p.current_version = v.version WHERE p.id = ?',
    ).pluck().get('bot-1') as string) as Record<string, unknown>;
    const unfinished = (stage: string) => h.sqlite!.prepare('UPDATE bot_profile_versions SET capabilities_json = ? WHERE bot_id = ?')
      .run(JSON.stringify({ invitation: { id: 'invite-1', stage } }), 'bot-1');

    it.each(['profile', 'skills', 'avatar', 'welcome', 'failed'])('replaces the profile and ends the %s meeting', async (stage) => {
      unfinished(stage);
      const updated = await updateStoredBotProfile({ id: 'bot-1', name: 'Cindy', enabled: true }, undefined, undefined,
        { replacesUnfinishedMeeting: true });
      expect(updated.name).toBe('Cindy');
      expect(stored().invitation).toBeUndefined();
      await expect(invoke('local-db:bots:create-canonical-session', {
        botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: updated.currentVersion,
      })).resolves.toMatchObject({ created: true });
    });

    it('retries into the main task once the owner sets the companions\' default model', async () => {
      await invoke('local-db:bots:create', { id: 'bot-follow', name: 'Cindy', capabilities: {} });
      h.providers = [{
        id: 'custom-gateway', connected: true, source: 'user', agents: ['pi'], auth: { method: 'api-key' },
        models: { pi: [{ id: 'custom-model', efforts: [], defaultEffort: null, defaultEnabled: true }] },
      }] as unknown as ProviderView[];
      const createMain = () => invoke('local-db:bots:create-canonical-session', {
        botId: 'bot-follow', expectedCanonicalSessionId: null, expectedProfileVersion: 1 });
      try {
        await expect(createMain()).rejects.toThrow('请先连接模型供应商或选择伙伴模型');
        await expect(createMain()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED', reason: 'BOT_MODEL_REQUIRED' });
        const { ensureBotCanonicalSession } = await import('../../../maker-ipc/botCanonicalSessionEnsure');
        const ensured = await ensureBotCanonicalSession('bot-follow', { allowMissingModel: true });
        expect(ensured).toMatchObject({ ok: true, missingModel: true });
        const retry = () => ensureBotCanonicalSession('bot-follow', { allowMissingModel: true });
        await expect(retry()).resolves.toEqual(ensured);
        await invoke('local-db:bots:create', { id: 'bot-follow-ipc', name: 'Cindy 2', capabilities: {} });
        const createIpcMain = () => invoke('local-db:bots:create-canonical-session', {
          botId: 'bot-follow-ipc', expectedCanonicalSessionId: null, expectedProfileVersion: 1 });
        await expect(createIpcMain()).rejects.toThrow('请先连接模型供应商或选择伙伴模型');
        await invoke('local-db:bots:model-chain-settings-set', { modelChain: [
          { harness: 'pi', providerId: 'custom-gateway', model: 'custom-model', effort: '', fastMode: false }] });
        await expect(createIpcMain()).resolves.toMatchObject({ created: true, session: { model: 'custom-model' } });
        await expect(retry()).resolves.toEqual({ ok: true, sessionId: ensured.ok ? ensured.sessionId : undefined });
      } finally { await modelSettings.resetBotModelChainSettings(); }
    });

    it('keeps a finished meeting record', async () => {
      unfinished('ready');
      await updateStoredBotProfile({ id: 'bot-1', name: 'Cindy' }, undefined, undefined, { replacesUnfinishedMeeting: true });
      expect(stored().invitation).toMatchObject({ id: 'invite-1', stage: 'ready' });
    });

    it('takes over an unfinished meeting next to a same-named companion while retaining avatar provenance', async () => {
      const local = await invoke('local-db:bots:create', {
        id: 'same-name-local', name: 'Cloud companion', avatar: '🐈',
      });
      unfinished('avatar');
      const host = createCompanionCloudHost({
        deliverToCanonical: async () => ({ ok: true }),
        ensureCanonicalSession: async () => 'unused',
        rebuildContext: async () => 'rebuilt',
        listDevices: async () => [],
      });
      await host.materializer!.updateProfile({ id: 'bot-1', name: 'Cloud companion',
        avatar: 'http://old-device.example/avatar.png' }, { assertCurrent() {} });
      const profile = await invoke('local-db:bots:get', 'bot-1');
      expect(profile).toMatchObject({ name: 'Cloud companion', avatar: '🤖' });
      expect(stored().invitation).toBeUndefined();
      expect(stored().cloudAvatarFallback).toBe(true);
      await expect(invoke('local-db:bots:create-canonical-session', {
        botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: profile.currentVersion,
      })).resolves.toMatchObject({ created: true });
      expect(await invoke('local-db:bots:get', 'same-name-local')).toEqual(local);
    });

    it('does not let a renderer or model body switch the protection off', async () => {
      unfinished('skills');
      await expect(invoke('local-db:bots:update', { id: 'bot-1', name: 'Cindy', replacesUnfinishedMeeting: true }))
        .rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      await expect(updateStoredBotProfile({ id: 'bot-1', name: 'Cindy' })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      expect(stored().invitation).toMatchObject({ stage: 'skills' });
    });
  });

  describe('cloud take-over next to a same-named local companion', () => {
    const names = () => h.sqlite!.prepare("SELECT id FROM bot_profiles WHERE display_name = 'Release Bot' ORDER BY id").pluck().all();

    it('preserves uploaded memories while a migrated workspace is unavailable', async () => {
      const botId = 'bot-1';
      h.ownerScopeKey = 'workspace-migration-cloud-fixture:1';
      const owner = join(h.userDataDir, createHash('sha256').update(h.ownerScopeKey).digest('hex'));
      const source = join(owner, 'bots', botId, 'workspace');
      const target = join(h.userDataDir, 'migrated-cloud-workspace');
      const filename = 'notes.md';
      const key = `${COMPANION_MEMORY_PREFIX}${filename}`;
      h.sqlite!.prepare('UPDATE bot_profile_versions SET capabilities_json = ? WHERE bot_id = ?')
        .run(JSON.stringify({ projectMode: true }), botId);
      await fsPromises.mkdir(join(source, '.cindy', 'memory'), { recursive: true });
      await fsPromises.writeFile(join(source, '.cindy', 'memory', filename), 'keep this in the cloud');
      await requestWorkspaceMove(owner, botId, target, () => {});
      const { backup } = await workspaceMoveStatus(owner, botId);
      const receipts = join(owner, 'workspace-migrations');
      const journal = join(receipts, (await fsPromises.readdir(receipts)).find(name => name.endsWith('.json'))!);
      const registered = JSON.parse(await fsPromises.readFile(journal, 'utf8'));
      await fsPromises.rename(source, backup!);
      await fsPromises.cp(backup!, target, { recursive: true });
      await fsPromises.symlink(target, source, process.platform === 'win32' ? 'junction' : 'dir');
      await fsPromises.writeFile(journal, JSON.stringify({ ...registered, phase: 'completed', targetIdentity: await directoryIdentity(target) }));
      const host = createCompanionCloudHost({
        deliverToCanonical: async () => ({ ok: true }), ensureCanonicalSession: async () => 'unused',
        rebuildContext: async () => 'rebuilt', listDevices: async () => [],
      });
      const { state } = memoryState();
      const { api, calls } = fakeApi((_route, method) => method === 'POST' ? { revision: 1 } : []);
      const uploader = createCompanionUploader({ api, state, readValues: id => host.readValues(id) });
      try {
        await uploader.syncBot(botId, 'cloud-actor');
        expect(calls).toContainEqual(expect.objectContaining({ method: 'POST', data: expect.objectContaining({ key, value: { filename, content: 'keep this in the cloud' } }) }));
        const uploaded = state.bot(botId)?.prefs[key];
        calls.length = 0;
        await fsPromises.rename(target, `${target}-offline`);
        await expect(uploader.syncBot(botId, 'cloud-actor')).rejects.toThrow('MOVED_WORKSPACE_UNAVAILABLE');
        await expect(host.readValues(botId, 'skills')).rejects.toThrow('MOVED_WORKSPACE_UNAVAILABLE');
        expect(calls).toEqual([]);
        expect(state.bot(botId)?.prefs[key]).toEqual(uploaded);
        await fsPromises.rename(`${target}-offline`, target);
        await expect(uploader.syncBot(botId, 'cloud-actor')).resolves.toBe(0);
      } finally {
        companionHomes.reset();
      }
    });

    it.each([
      { field: 'identitySource', status: 'active' }, { field: 'userContextSource', status: 'active' },
      { field: 'identitySource', status: 'paused' }, { field: 'userContextSource', status: 'paused' },
    ] as const)('edits only the rejected local $field ($status) and refuses a stale source', async ({ field, status }) => {
      const id = `repair-local-${field.toLowerCase()}`;
      await invoke('local-db:bots:create', { id, name: 'Local name', description: 'Local description',
        identitySource: 'Keep identity', userContextSource: 'Keep user context' });
      if (status === 'paused') await invoke('local-db:bots:update', { id, enabled: false });
      expect(await invoke('local-db:bots:get', id)).toMatchObject({ status });
      const home = join(h.userDataDir, createHash('sha256').update(h.ownerScopeKey).digest('hex'), 'bots', id);
      const file = join(home, field === 'identitySource' ? 'SOUL.md' : 'memories/USER.md');
      const untouched = join(home, field === 'identitySource' ? 'memories/USER.md' : 'SOUL.md');
      const kept = readFileSync(untouched, 'utf8');
      const original = 'x'.repeat(12001);
      writeFileSync(file, original);
      const host = createCompanionCloudHost({ deliverToCanonical: async () => ({ ok: true }),
        ensureCanonicalSession: async () => 'unused', rebuildContext: async () => 'rebuilt', listDevices: async () => [] });
      const fields = [{ field, source: original, maxLength: 12000 }];
      await host.repairProfileSources!(id, fields, { [field]: 'Owner correction' }, { assertCurrent() {} });
      expect(readFileSync(file, 'utf8').trim()).toBe('Owner correction');
      expect(readFileSync(untouched, 'utf8')).toBe(kept);
      expect(await invoke('local-db:bots:get', id)).toMatchObject({ status, name: 'Local name', description: 'Local description' });
      writeFileSync(file, 'New edit while the draft was open');
      await expect(host.repairProfileSources!(id, fields, { [field]: 'Stale correction' }, { assertCurrent() {} }))
        .rejects.toMatchObject({ reason: 'changed' });
      expect(readFileSync(file, 'utf8')).toBe('New edit while the draft was open');
    });

    it.each(['identitySource', 'userContextSource'] as const)('keeps the repair draft after a failed %s file write and retries it', async field => {
      const id = `repair-write-${field.toLowerCase()}`;
      await invoke('local-db:bots:create', { id, name: 'Local name', identitySource: 'Old identity', userContextSource: 'Old user' });
      await invoke('local-db:bots:update', { id, enabled: false });
      const home = join(h.userDataDir, createHash('sha256').update(h.ownerScopeKey).digest('hex'), 'bots', id);
      const files = { identitySource: join(home, 'SOUL.md'), userContextSource: join(home, 'memories', 'USER.md') };
      const source = 'x'.repeat(12001);
      for (const file of Object.values(files)) writeFileSync(file, source);
      const actor = { id: 'repair-write-actor', kind: 'bot', externalId: id, name: 'Cloud name', homeDeviceId: 'self' };
      const { api } = fakeApi(route => route === '/preferences' ? [{ key: 'companion.profile.v1', revision: 1,
        value: { name: 'Cloud name', description: '', soul: source, user: source, systemPrompt: '' } }] : {});
      const { state } = memoryState();
      const host = createCompanionCloudHost({ deliverToCanonical: async () => ({ ok: true }),
        ensureCanonicalSession: async () => 'unused', rebuildContext: async () => 'rebuilt', listDevices: async () => [] });
      host.openState = () => state;
      const runtime = startCompanionCloud({ api, host, endpoint: 'https://synthetic.invalid', humanActorId: 'human',
        selfDeviceId: 'self', current: () => true, bots: () => [], actors: () => [actor], initialKick: false });
      const rename = fsPromises.rename.bind(fsPromises);
      let blocked = true;
      const failure = vi.spyOn(fsPromises, 'rename').mockImplementation(async (from, to) => {
        if (blocked && String(to).replaceAll('\\', '/').endsWith(`/bots/${id}/${field === 'identitySource' ? 'SOUL.md' : 'memories/USER.md'}`))
          throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
        return rename(from, to);
      });
      try {
        runtime.reconcile([{ id, status: 'paused' }]);
        const opened = await runtime.repairProfile(id, { action: 'read' });
        if (!opened.ok || !opened.draft) throw new Error('Missing repair draft');
        const request = { action: 'save' as const, token: opened.draft.token,
          values: { identitySource: 'Corrected identity', userContextSource: 'Corrected user' } };
        expect(runtime.installConfirmed(id)).toBe(true);
        expect(await runtime.repairProfile(id, request)).toEqual({ ok: false, code: 'FAILED' });
        expect(readFileSync(files[field], 'utf8')).toBe(source);
        blocked = false;
        expect(await runtime.repairProfile(id, request)).toEqual({ ok: true });
        for (const key of ['identitySource', 'userContextSource'] as const) expect(readFileSync(files[key], 'utf8')).toBe(request.values[key]);
        expect((await host.readValues(id)).find(row => row.key === 'companion.profile.v1')?.value)
          .toMatchObject({ soul: 'Corrected identity', user: 'Corrected user' });
        expect(await invoke('local-db:bots:get', id)).toMatchObject({ name: 'Local name', status: 'paused' });
      } finally { failure.mockRestore(); runtime.dispose(); }
    });

    it.each(['identitySource', 'userContextSource'] as const)('preserves the real source boundary through take-over: %s', async field => {
      const actor = { id: 'profile-actor', kind: 'bot', externalId: 'profile-limit', name: 'Profile limit', avatar: null, homeDeviceId: 'old-home' };
      let source = 'x'.repeat(12001);
      const { state } = memoryState();
      const host = createCompanionCloudHost({ deliverToCanonical: async () => ({ ok: true }),
        ensureCanonicalSession: async () => 'unused', rebuildContext: async () => 'rebuilt', listDevices: async () => [] });
      host.openState = () => state;
      const failure = { field, maxLength: 12000 };
      const draft = () => ({ id: actor.externalId, name: actor.name, description: '', identitySource: '', userContextSource: '', avatar: null, [field]: source });
      await expect(host.materializer!.createProfile(draft(), { assertCurrent() {} }))
        .rejects.toMatchObject({ code: 'INVALID_PARAMS', failure });
      const { api, calls } = fakeApi((route, method) => {
        if (route === '/actors') return [actor];
        if (route === '/preferences') return method === 'GET' ? [{ key: 'companion.profile.v1', revision: 1, value: {
          name: actor.name, description: '', soul: field === 'identitySource' ? source : '',
          systemPrompt: '', user: field === 'userContextSource' ? source : '',
        } }] : { revision: 1 };
        if (route === '/conversations') return { id: '10000000-0000-4000-8000-000000000001' };
        if (route.includes('/messages?')) return [];
        return {};
      });
      const runtime = startCompanionCloud({ api, host, endpoint: 'https://synthetic.invalid', humanActorId: 'human', selfDeviceId: 'self',
        current: () => true, bots: () => [], actors: () => [actor], initialKick: false });
      try {
        expect(await runtime.takeOver(actor.externalId)).toEqual({ ok: false, code: 'FAILED', profileFailure: failure });
        expect(calls.every(call => call.method === 'GET')).toBe(true);
        expect(actor.homeDeviceId).toBe('old-home');
        expect(h.sqlite!.prepare('SELECT id FROM bot_profiles WHERE id = ?').get(actor.externalId)).toBeUndefined();
        source = `  ${'x'.repeat(12000)}  `;
        expect(await runtime.takeOver(actor.externalId)).toEqual({ ok: true });
        const original = await invoke('local-db:bots:get', actor.externalId);
        source = 'x'.repeat(12001);
        await expect(host.materializer!.updateProfile(draft(), { assertCurrent() {} }))
          .rejects.toMatchObject({ code: 'INVALID_PARAMS', failure });
        expect(await invoke('local-db:bots:get', actor.externalId)).toEqual(original);
        expect(await runtime.takeOver(actor.externalId)).toEqual({ ok: false, code: 'FAILED', profileFailure: failure });
        state.update(actor.externalId, actor.id, entry => { entry.demoted = true; });
        const repair = await runtime.repairProfile(actor.externalId, { action: 'read' });
        if (!repair.ok || !repair.draft) throw new Error('Missing recovery editor');
        expect(repair.draft.fields[0]?.source).toBe(source);
        expect(await runtime.repairProfile(actor.externalId, { action: 'save', token: repair.draft.token,
          values: { [field]: 'y'.repeat(12000) } })).toEqual({ ok: true });
        const backups = join(h.userDataDir, createHash('sha256').update(h.ownerScopeKey).digest('hex'), 'companion-cloud-backups');
        const saved = await fsPromises.readdir(backups);
        const originals = await Promise.all(saved.filter(name => name.startsWith('profile-repair-'))
          .map(async name => JSON.parse(await fsPromises.readFile(join(backups, name, 'profile.json'), 'utf8'))));
        expect(originals).toContainEqual(expect.objectContaining({ botId: actor.externalId,
          profile: expect.objectContaining({ [field === 'identitySource' ? 'soul' : 'user']: source }) }));
        expect(state.isDemoted(actor.externalId)).toBe(false);
        expect(runtime.profileFailure(actor.externalId)).toBeUndefined();
      } finally { runtime.dispose(); companionHomes.reset(); }
    });

    it('recovers the original companion after its destination default becomes usable', async () => {
      const botId = 'bot-1';
      const route = { harness: 'pi', providerId: 'xd', model: 'previous-choice', effort: 'high', fastMode: false };
      h.sqlite!.prepare('UPDATE bot_profile_versions SET capabilities_json = ? WHERE bot_id = ?')
        .run(JSON.stringify({ modelChainOverride: [route] }), botId);
      const actor = { id: 'actor-1', kind: 'bot', externalId: botId, name: 'Mia', avatar: null, homeDeviceId: 'self' };
      const room = '10000000-0000-4000-8000-000000000001';
      const { state } = memoryState();
      state.update(botId, actor.id, entry => { entry.demoted = true; });
      const { ensureBotCanonicalSession } = await import('../../../maker-ipc/botCanonicalSessionEnsure');
      const host = createCompanionCloudHost({ deliverToCanonical: async () => ({ ok: true }),
        ensureCanonicalSession: async (id, options) => {
          const result = await ensureBotCanonicalSession(id, options);
          if (!result.ok) throw new Error(result.errorCode);
          return result.sessionId;
        }, rebuildContext: async () => 'rebuilt', listDevices: async () => [] });
      host.openState = () => state;
      const { api } = fakeApi((path, method) => {
        if (path === '/actors') return [actor];
        if (path === '/preferences' && method === 'GET') return [
          { key: 'companion.profile.v1', revision: 1, value: { name: 'Mia', description: '', soul: '', user: '', systemPrompt: '' } },
          { key: 'companion.capabilities.v1', revision: 1, value: { memory: true } },
        ];
        if (path === '/conversations') return { id: room };
        if (path.includes('/messages?')) return [{ id: 'before-move', seq: '1', authorId: 'human', origin: 'chat',
          createdAt: '2026-10-01T12:00:00Z', content: [{ type: 'text', text: 'Before the move' }] }];
        return {};
      });
      const control = await import('../../../maker-ipc/appDefaultModelControl.js');
      vi.mocked(control.validateTaskModel).mockResolvedValue(false);
      const runtime = startCompanionCloud({ api, host, endpoint: 'https://synthetic.invalid', humanActorId: 'human',
        selfDeviceId: 'self', current: () => true, bots: () => [], actors: () => [actor], initialKick: false });
      try {
        runtime.reconcile([]);
        await vi.waitFor(() => expect(runtime.needsModelSetup(botId)).toBe(true));
        expect(state.isDemoted(botId)).toBe(true);
        vi.mocked(control.validateTaskModel).mockResolvedValue(true);
        expect(await runtime.takeOver(botId)).toEqual({ ok: true });
        const profile = await invoke('local-db:bots:get', botId);
        expect(profile.capabilities.modelChainOverride).toBeNull();
        const history = await host.latestRows(profile.canonicalSessionId, 10);
        expect(history).toHaveLength(1);
        expect(history[0]?.clientId).toBe('cloud-history:before-move');
        expect(JSON.parse(history[0]!.content)).toMatchObject({ text: 'Before the move' });
        expect(state.isDemoted(botId)).toBe(false);
      } finally {
        runtime.dispose();
        companionHomes.reset();
        vi.mocked(control.validateTaskModel).mockResolvedValue(true);
      }
    });

    it.each(['missing', 'remote', 'local', 'unregistered'] as const)('handles a local Cindy copy during take-over: %s', async location => {
      h.sqlite!.prepare('UPDATE bot_profile_versions SET capabilities_json = ? WHERE bot_id = ?')
        .run(JSON.stringify({ templateId: 'cindy' }), 'bot-1');
      const original = await invoke('local-db:bots:get', 'bot-1');
      const actor = { id: 'incoming-actor', kind: 'bot', externalId: 'incoming_cindy', name: 'Cloud Cindy', avatar: null, homeDeviceId: 'old-home' };
      const actors = [actor, ...(['missing', 'unregistered'].includes(location) ? [] : [{ id: 'old-actor', kind: 'bot', externalId: 'bot-1', name: 'Old Cindy', avatar: null,
        homeDeviceId: location === 'local' ? 'self' : 'elsewhere' }])];
      const { state } = memoryState();
      if (location !== 'unregistered') state.update('bot-1', 'old-actor', entry => { entry.demoted = true; });
      const host = createCompanionCloudHost({ deliverToCanonical: async () => ({ ok: true }),
        ensureCanonicalSession: async () => 'unused', rebuildContext: async () => 'rebuilt', listDevices: async () => [] });
      host.openState = () => state;
      const publish = () => host.homes.update(companionSnapshot({ enabled: true, selfDeviceId: 'self', humanActorId: 'human', actors,
        demotedBotIds: state.demotedBotIds() }));
      const { api, calls } = fakeApi((route, method) => {
        if (route === '/actors') return actors;
        if (route === '/preferences') return method === 'GET' ? [{ key: 'companion.profile.v1', revision: 1, value: {
          name: 'Cloud Cindy', description: '', soul: 'Cloud identity', systemPrompt: '', user: '', templateId: 'cindy',
        } }] : { revision: 1 };
        if (route === '/conversations') return { id: '10000000-0000-4000-8000-000000000001' };
        if (route.includes('/messages?')) return [];
        return {};
      });
      publish();
      const runtime = startCompanionCloud({ api, host, endpoint: 'https://synthetic.invalid', humanActorId: 'human', selfDeviceId: 'self',
        current: () => true, bots: () => [], actors: () => actors, publish, initialKick: false });
      try {
        const result = await runtime.takeOver(actor.externalId);
        if (location === 'local' || location === 'unregistered') {
          expect(result).toEqual({ ok: false, code: 'LOCAL_CINDY_CONFLICT', conflictingBotId: 'bot-1', conflictingDeviceId: 'self' });
          expect(await invoke('local-db:bots:list', {})).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'bot-1' })]));
          expect(calls.every(call => call.method === 'GET')).toBe(true);
          expect(actor.homeDeviceId).toBe('old-home');
        } else {
          expect(result).toEqual({ ok: true });
          expect(await invoke('local-db:bots:get', actor.externalId)).toMatchObject({ id: actor.externalId, name: 'Cloud Cindy', status: 'active' });
          expect(actor.homeDeviceId).toBe('self');
          expect(await runtime.takeOver(actor.externalId)).toEqual({ ok: true });
          expect(state.isDemoted(actor.externalId)).toBe(false);
          expect(await invoke('local-db:bots:create', { id: 'another_cindy', name: 'Another Cindy', templateId: 'cindy' }))
            .toMatchObject({ id: actor.externalId });
        }
        expect(await invoke('local-db:bots:get', 'bot-1')).toEqual(original);
        expect(state.isDemoted('bot-1')).toBe(location !== 'unregistered');
      } finally { runtime.dispose(); companionHomes.reset(); }
    });

    it.each(['same-id', 'different-id', 'legacy-identity'] as const)('restores Cindy by identity: %s', async scenario => {
      h.sqlite!.prepare('UPDATE bot_profile_versions SET capabilities_json = ?, identity_source = ? WHERE bot_id = ?')
        .run(JSON.stringify(scenario === 'legacy-identity' ? {} : { templateId: 'cindy' }),
          scenario === 'legacy-identity' ? BOT_TEMPLATE_PRESET_IDENTITIES.cindy : 'Custom Cindy identity', 'bot-1');
      const original = await invoke('local-db:bots:get', 'bot-1');
      const id = scenario === 'same-id' ? 'bot-1' : 'incoming_cindy';
      const host = createCompanionCloudHost({
        deliverToCanonical: async () => ({ ok: true }), ensureCanonicalSession: async () => 'unused',
        rebuildContext: async () => 'rebuilt', listDevices: async () => [],
      });
      const { state } = memoryState();
      const { api } = fakeApi(route => route === '/preferences'
        ? [{ key: 'companion.profile.v1', revision: 1, value: {
          name: 'Cloud Cindy', description: '', soul: 'Cloud identity', systemPrompt: '', user: '', templateId: 'cindy',
        } }] : []);
      const restore = () => materializeCompanion({ api, state,
        host: { ...host.materializer!, latestRows: host.latestRows },
        actor: { id: 'cloud-actor', externalId: id, name: 'Cloud Cindy', avatar: null }, roomId: async () => 'room',
      });
      if (scenario === 'same-id') {
        expect(await restore()).toMatchObject({ created: false });
        expect(await restore()).toMatchObject({ created: false, inserted: 0 });
        expect(await invoke('local-db:bots:get', id)).toMatchObject({ id, name: 'Cloud Cindy' });
        expect(state.isDemoted(id)).toBe(false);
      } else {
        await expect(restore()).rejects.toMatchObject({ message: 'LOCAL_CINDY_CONFLICT', conflictingBotId: 'bot-1' });
        expect(await invoke('local-db:bots:get', 'bot-1')).toEqual(original);
        expect(state.isDemoted(id)).toBe(true);
        expect(state.bot(id)?.backedUp).toBeUndefined();
        h.sqlite!.prepare("UPDATE bot_profiles SET status = 'archived' WHERE id = ?").run('bot-1');
        expect(await host.materializer!.findConflictingCindy!(id)).toBeNull();
      }
      expect(h.sqlite!.prepare('SELECT id FROM bot_profiles').pluck().all()).toEqual(['bot-1']);
    });

    it('creates a same-named cloud copy with persisted fallback avatar provenance', async () => {
      const local = await invoke('local-db:bots:get', 'bot-1');
      const host = createCompanionCloudHost({
        deliverToCanonical: async () => ({ ok: true }),
        ensureCanonicalSession: async () => 'unused',
        rebuildContext: async () => 'rebuilt',
        listDevices: async () => [],
      });
      await host.materializer!.createProfile({ id: 'import_other', name: 'Release Bot',
        description: '', identitySource: '', userContextSource: '',
        avatar: 'http://old-device.example/avatar.png' }, { assertCurrent() {} });
      const profile = await invoke('local-db:bots:get', 'import_other');
      expect(profile).toMatchObject({ name: 'Release Bot', avatar: '🤖' });
      const stored = JSON.parse(h.sqlite!.prepare(
        'SELECT v.capabilities_json FROM bot_profile_versions v JOIN bot_profiles p ON p.id = v.bot_id AND p.current_version = v.version WHERE p.id = ?',
      ).pluck().get('import_other') as string) as Record<string, unknown>;
      expect(stored.cloudAvatarFallback).toBe(true);
      expect(names()).toEqual(['bot-1', 'import_other']);
      expect(await invoke('local-db:bots:get', 'bot-1')).toEqual(local);
    });

    it('creates the copy without the name check', async () => {
      const { createBotProfile } = await import('../bots');
      const created = await createBotProfile({ id: 'import_other', name: 'release bot' }, { allowSameName: true });
      expect(created.id).toBe('import_other');
      await createBotProfile({ id: 'import_third', name: 'Release Bot' }, { allowSameName: true });
      expect(names()).toEqual(['bot-1', 'import_third']);
    });

    it('still refuses a same-named ordinary creation', async () => {
      const { createBotProfile } = await import('../bots');
      await expect(createBotProfile({ id: 'import_other', name: 'Release Bot' })).rejects.toMatchObject({ code: 'ALREADY_EXISTS' });
      await expect(createBotProfile({ id: 'import_other', name: 'Release Bot' }, { templateId: undefined })).rejects.toMatchObject({ code: 'ALREADY_EXISTS' });
      expect(names()).toEqual(['bot-1']);
    });

    it('does not let a renderer or model body switch the name check off', async () => {
      const { createBotProfile } = await import('../bots');
      for (const flag of ['allowSameName', 'allowDuplicateName', 'inactiveCindyIds']) {
        await expect(invoke('local-db:bots:create', { id: 'import_other', name: 'Release Bot', [flag]: true }))
          .rejects.toMatchObject({ code: 'ALREADY_EXISTS' });
        await expect(createBotProfile({ id: 'import_other', name: 'Release Bot', [flag]: true })).rejects.toMatchObject({ code: 'ALREADY_EXISTS' });
      }
      expect(names()).toEqual(['bot-1']);
    });

    it('does not let a public request supply inactive Cindy identities', async () => {
      await invoke('local-db:bots:create', { id: 'local-cindy', name: 'Cindy', templateId: 'cindy' });
      const { createBotProfile } = await import('../bots');
      await expect(createBotProfile({ id: 'forged_cindy', name: 'Another', inactiveCindyIds: ['local-cindy'] },
        { templateId: 'cindy', allowSameName: true })).rejects.toMatchObject({ code: 'ALREADY_EXISTS' });
      expect(h.sqlite!.prepare("SELECT COUNT(*) FROM bot_profiles WHERE id = 'forged_cindy'").pluck().get()).toBe(0);
    });

    it('keeps the default Cindy unique for a take-over', async () => {
      const { createBotProfile } = await import('../bots');
      await invoke('local-db:bots:create', { id: 'local-cindy', name: 'Cindy', templateId: 'cindy' });
      await expect(createBotProfile({ id: 'import_cindy', name: 'Cindy 2' }, { templateId: 'cindy', allowSameName: true }))
        .rejects.toMatchObject({ code: 'ALREADY_EXISTS' });
      expect(h.sqlite!.prepare("SELECT COUNT(*) FROM bot_profiles WHERE id = 'import_cindy'").pluck().get()).toBe(0);
    });

    it('takes over an existing copy whose cloud name now matches another local companion', async () => {
      await invoke('local-db:bots:create', { id: 'import_copy', name: 'Copy' });
      await expect(updateStoredBotProfile({ id: 'import_copy', name: 'Release Bot' })).rejects.toMatchObject({ code: 'ALREADY_EXISTS' });
      await expect(invoke('local-db:bots:update', { id: 'import_copy', name: 'Release Bot', allowSameName: true }))
        .rejects.toMatchObject({ code: 'ALREADY_EXISTS' });
      const updated = await updateStoredBotProfile({ id: 'import_copy', name: 'Release Bot' }, undefined, undefined, { allowSameName: true });
      expect(updated.name).toBe('Release Bot');
      expect(names()).toEqual(['bot-1', 'import_copy']);
    });
  });

  it('allows profile edits while an existing companion retries only its portrait', async () => {
    await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 1,
    });
    h.sqlite!.prepare('UPDATE bot_profile_versions SET capabilities_json = ? WHERE bot_id = ?')
      .run(JSON.stringify({ invitation: { id: 'invite-1', stage: 'avatar' } }), 'bot-1');
    const updated = await invoke('local-db:bots:update', { id: 'bot-1', name: 'New name' });
    expect(updated.name).toBe('New name');
    expect(updated.invitation.stage).toBe('avatar');
  });

  it('persists scheduler follow and input handoff choices to the saved profile version in both directions', async () => {
    for (const capabilities of [
      { allowSchedulerFollow: true, inputHandoff: false },
      { allowSchedulerFollow: false, inputHandoff: true },
    ]) {
      const saved = await invoke('local-db:bots:update', { id: 'bot-1', capabilities });
      const loaded = await invoke('local-db:bots:get', 'bot-1');
      const version = h.sqlite!.prepare(
        'SELECT capabilities_json FROM bot_profile_versions WHERE bot_id = ? AND version = ?',
      ).get('bot-1', saved.currentVersion) as { capabilities_json: string };

      expect(JSON.parse(version.capabilities_json)).toMatchObject(capabilities);
      for (const profile of [saved.capabilities, loaded.capabilities]) {
        expect(profile.allowSchedulerFollow === true).toBe(capabilities.allowSchedulerFollow);
        expect(profile.inputHandoff !== false).toBe(capabilities.inputHandoff);
      }
    }
  });

  it.each([['ask', 'ask'], ['auto', 'auto'], ['trusted', 'bypassPermissions']])('applies saved %s permissions to the existing chat and live runtime', async (permissions, mode) => {
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 1,
    });
    const setPermissionMode = vi.fn(async () => {});
    h.getSession.mockReturnValue({ compactSession: vi.fn(), setPermissionMode });
    await invoke('local-db:bots:update', { id: 'bot-1', capabilities: { permissions } });
    expect(h.sqlite!.prepare('SELECT permission_mode AS mode FROM sessions WHERE id = ?').get(created.session.id)).toEqual({ mode });
    expect(setPermissionMode).toHaveBeenCalledWith(mode);
    h.sqlite!.prepare("UPDATE sessions SET permission_mode = 'default' WHERE id = ?").run(created.session.id);
    await invoke('local-db:bots:update', { id: 'bot-1', capabilities: { permissions } });
    expect(h.sqlite!.prepare('SELECT permission_mode AS mode FROM sessions WHERE id = ?').get(created.session.id)).toEqual({ mode });
  });

  it.each([['ask', 'bypassPermissions', 'trusted'], ['trusted', 'ask', 'ask']])(
    'preserves a newer permission through an in-flight profile edit (%s -> %s)',
    async (previous, mode, expected) => {
      const initial = await invoke('local-db:bots:update', { id: 'bot-1', capabilities: { permissions: previous } });
      const created = await invoke('local-db:bots:create-canonical-session', {
        botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: initial.currentVersion,
      });
      const lane = await ensureBotChannelLaneSession({ botId: 'bot-1', routeKey: 'im:feishu:fixture:g:1', title: 'Fixture' });
      if (!lane.ok) throw new Error(lane.message);
      const runTx = h.tx!;
      let interleaved = false;
      h.tx = async (name, args) => {
        if (name === 'bots.updateProfile' && !interleaved) {
          interleaved = true;
          await runTx('bots.persistSessionPermission', { sessionId: created.session.id, mode });
        }
        return runTx(name, args);
      };
      const updated = await invoke('local-db:bots:update', { id: 'bot-1', name: 'Edited name' });
      expect(interleaved).toBe(true);
      expect(updated).toMatchObject({ name: 'Edited name', capabilities: { permissions: expected } });
      expect(h.sqlite!.prepare('SELECT permission_mode FROM sessions WHERE id IN (?, ?)').pluck().all(created.session.id, lane.sessionId))
        .toEqual([mode, mode]);
      const next = await ensureBotChannelLaneSession({ botId: 'bot-1', routeKey: 'im:feishu:fixture:g:2', title: 'New fixture' });
      if (!next.ok) throw new Error(next.message);
      expect(h.sqlite!.prepare('SELECT permission_mode FROM sessions WHERE id = ?').pluck().get(next.sessionId)).toBe(mode);
    },
  );

  it('repairs legacy permissions during new channel creation and hot-switches an existing lane', async () => {
    const initial = await invoke('local-db:bots:update', { id: 'bot-1', capabilities: { permissions: 'ask' } });
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: initial.currentVersion,
    });
    const existing = await ensureBotChannelLaneSession({ botId: 'bot-1', routeKey: 'im:feishu:fixture:g:1', title: 'Old' });
    if (!existing.ok) throw new Error(existing.message);
    h.sqlite!.prepare("UPDATE sessions SET permission_mode = 'bypassPermissions' WHERE id = ?").run(created.session.id);
    const live = { compactSession: vi.fn(), stablePermissionModeState: { mode: 'ask' },
      setPermissionMode: vi.fn(async (mode: string) => { live.stablePermissionModeState = { mode }; }) };
    h.getSession.mockImplementation(id => id === existing.sessionId ? live : null);
    const next = await ensureBotChannelLaneSession({ botId: 'bot-1', routeKey: 'im:feishu:fixture:g:2', title: 'New' });
    if (!next.ok) throw new Error(next.message);
    expect(live.stablePermissionModeState.mode).toBe('bypassPermissions');
    expect(live.setPermissionMode).toHaveBeenCalledTimes(1);
    expect(h.sqlite!.prepare('SELECT permission_mode FROM sessions WHERE id IN (?, ?, ?)').pluck()
      .all(created.session.id, existing.sessionId, next.sessionId)).toEqual(Array(3).fill('bypassPermissions'));
    expect((await invoke('local-db:bots:get', 'bot-1')).capabilities.permissions).toBe('trusted');
  });

  it('tightens a live channel from settings without a canonical link', async () => {
    await invoke('local-db:bots:update', { id: 'bot-1', capabilities: { permissions: 'trusted' } });
    const lane = await ensureBotChannelLaneSession({ botId: 'bot-1', routeKey: 'im:feishu:fixture:g:orphan', title: 'Orphan' });
    if (!lane.ok) throw new Error(lane.message);
    const live = { compactSession: vi.fn(), stablePermissionModeState: { mode: 'bypassPermissions' },
      setPermissionMode: vi.fn(async (mode: string) => { live.stablePermissionModeState = { mode }; }) };
    h.getSession.mockImplementation(id => id === lane.sessionId ? live : null);
    await invoke('local-db:bots:update', { id: 'bot-1', capabilities: { permissions: 'ask' } });
    expect(live.stablePermissionModeState.mode).toBe('ask');
    expect(live.setPermissionMode).toHaveBeenCalledWith('ask');
    expect(h.sqlite!.prepare('SELECT permission_mode FROM sessions WHERE id = ?').pluck().get(lane.sessionId)).toBe('ask');
  });

  it.each([
    ['选择模型', capabilitiesWithModelChain],
    ['改回跟随默认', capabilitiesFollowingDefault],
  ])('给伙伴换模型时保留当前权限：%s', async (_label, select) => {
    const initial = await invoke('local-db:bots:get', 'bot-1');
    const main = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: initial.currentVersion,
    });
    const lane = await ensureBotChannelLaneSession({ botId: 'bot-1', routeKey: 'im:feishu:fixture:g:1', title: 'Fixture' });
    if (!lane.ok) throw new Error(lane.message);
    const ids: string[] = [main.session.id, lane.sessionId];
    const live = new Map(ids.map(id => {
      const session = { compactSession: vi.fn(), stablePermissionModeState: { mode: 'bypassPermissions' },
        setPermissionMode: vi.fn(async (mode: string) => { session.stablePermissionModeState = { mode }; }) };
      return [id, session] as const;
    }));
    h.getSession.mockImplementation(id => live.get(id ?? '') ?? null);
    const modes = () => ids.flatMap(id => [
      h.sqlite!.prepare('SELECT permission_mode FROM sessions WHERE id = ?').pluck().get(id),
      live.get(id)!.stablePermissionModeState.mode,
    ]);
    const onBotPermissionChanged = vi.fn();
    const choose = (sessionId: string, mode: string) => commitSessionPermissionModeWith({
      maker: { getSession: h.getSession } as never, assertPermissionSettingsEditable: async () => {},
      broadcastSessionPatched() {}, syncBotLinkedLanePermissions, onBotPermissionChanged,
      markRemoteSettingPersistedInsideHandler() {}, log: { warn() {} } as never,
    }, sessionId, mode);

    expect(modes()).toEqual(Array(4).fill('bypassPermissions'));
    await choose(main.session.id, 'ask');
    await choose(main.session.id, 'ask');
    expect(onBotPermissionChanged.mock.calls).toEqual([['bot-1']]);

    const route: BotModelRoute = { harness: 'pi', providerId: 'xd', model: 'auto', effort: 'high', fastMode: false };
    const next = select(initial.capabilities, [route])!;
    const saved = await invoke('local-db:bots:update', { id: 'bot-1', capabilities: modelSelectionPatch(initial.capabilities, next) });
    expect(saved.capabilities).toMatchObject({ permissions: 'ask', modelChainOverride: next.modelChainOverride });
    expect(modes()).toEqual(Array(4).fill('ask'));

    await choose(lane.sessionId, 'auto');
    expect(onBotPermissionChanged.mock.calls).toEqual([['bot-1'], ['bot-1']]);
    expect(modes()).toEqual(Array(4).fill('auto'));

    await invoke('local-db:bots:update', { id: 'bot-1', capabilities: { permissions: 'trusted' } });
    expect(modes()).toEqual(Array(4).fill('bypassPermissions'));
  });

  it('commits an explicit same-value permission after a concurrent composer choice', async () => {
    await invoke('local-db:bots:update', { id: 'bot-1', capabilities: { permissions: 'ask' } });
    const initial = await invoke('local-db:bots:get', 'bot-1');
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: initial.currentVersion,
    });
    const lane = await ensureBotChannelLaneSession({ botId: 'bot-1', routeKey: 'im:feishu:fixture:g:1', title: 'Fixture' });
    if (!lane.ok) throw new Error(lane.message);
    const runTx = h.tx!;
    let interleaved = false;
    h.tx = async (name, args) => {
      if (name === 'bots.updateProfile' && !interleaved) {
        interleaved = true;
        await runTx('bots.persistSessionPermission', { sessionId: created.session.id, mode: 'bypassPermissions' });
      }
      return runTx(name, args);
    };
    const updated = await invoke('local-db:bots:update', { id: 'bot-1', capabilities: { permissions: 'ask' } });
    expect(updated.capabilities.permissions).toBe('ask');
    expect(h.sqlite!.prepare('SELECT permission_mode FROM sessions WHERE id IN (?, ?)').pluck().all(created.session.id, lane.sessionId))
      .toEqual(['ask', 'ask']);
  });

  it('orders complete settings and composer permission commits with a real Session', async () => {
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 1,
    });
    let release!: () => void;
    let entered!: () => void;
    let validated!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const preflight = new Promise<void>(resolve => { validated = resolve; });
    const logger = { info() {}, debug() {}, trace() {}, warn() {}, error() {}, fatal() {}, child() { return logger; } };
    const live = new Session({ id: created.session.id, agentKind: 'codex', workDir: created.session.workingDir,
      permissionMode: 'ask', turnStallMs: 0, logger,
      capabilities: { permissionModes: [{ id: 'ask' }, { id: 'bypassPermissions' }], setPermissionModeMidSession: { supported: true } } as never,
      handle: { setInteractionResolver() {}, close: async () => {}, setPermissionMode: async (mode: string) => {
        if (mode === 'bypassPermissions') { entered(); await pending; }
      } } as never,
    });
    h.getSession.mockImplementation(id => id === live.id ? live as never : null);
    const composer = withSessionPermissionChange(live.id, async () => {
      await live.setPermissionMode('bypassPermissions');
      await h.tx!('bots.persistSessionPermission', { sessionId: live.id, mode: 'bypassPermissions' });
    });
    await started;
    h.validateCapabilityAdditions.mockImplementationOnce(async () => { validated(); });
    const settings = invoke('local-db:bots:update', { id: 'bot-1', name: 'Edited name', capabilities: { permissions: 'ask' } });
    await preflight;
    await new Promise<void>(resolve => setImmediate(resolve));
    release();
    try {
      await Promise.all([composer, settings]);
      expect(live.stablePermissionModeState?.mode).toBe('ask');
      expect(h.sqlite!.prepare('SELECT permission_mode FROM sessions WHERE id = ?').pluck().get(live.id)).toBe('ask');
      const profile = await invoke('local-db:bots:get', 'bot-1');
      expect(profile.capabilities.permissions).toBe('ask');
    } finally { await live.close(); }
  });

  it('retires a runtime whose permission change failed and keeps the saved setting for restart', async () => {
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 1,
    });
    h.getSession.mockReturnValue({ compactSession: vi.fn(), setPermissionMode: vi.fn(async () => { throw new Error('runtime disconnected'); }) });
    await expect(invoke('local-db:bots:update', { id: 'bot-1', capabilities: { permissions: 'ask' } })).rejects.toThrow('runtime disconnected');
    expect(h.closeSession).toHaveBeenCalledWith(created.session.id);
    expect(h.sqlite!.prepare('SELECT permission_mode AS mode FROM sessions WHERE id = ?').get(created.session.id)).toEqual({ mode: 'ask' });
    expect(h.requestRuntimeRefresh).not.toHaveBeenCalled();
  });

  it('stops profile saving before projecting or writing files under a newly selected owner', async () => {
    const runTx = h.tx!;
    h.tx = async (name, args) => {
      const result = await runTx(name, args);
      if (name === 'bots.updateProfile') h.ownerScopeKey = 'owner-b:2';
      return result;
    };
    await expect(invoke('local-db:bots:update', {
      id: 'bot-1', identitySource: 'Only belongs to owner A',
    })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(h.requestRuntimeRefresh).not.toHaveBeenCalled();
  });

  it('does not create a canonical task after the account changes during workspace preparation', async () => {
    h.ensureGit.mockImplementationOnce(async () => {
      h.ownerScopeKey = 'owner-b:2';
    });
    await expect(invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 1,
    })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(h.sqlite!.prepare('SELECT COUNT(*) AS count FROM sessions').get()).toEqual({ count: 0 });
  });

  it('projects the newest runtime snapshot without returning historical capability payloads', async () => {
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 1,
    });
    const insert = h.sqlite!.prepare(`INSERT INTO bot_runtime_snapshots
      (id, bot_id, session_id, profile_version, agent_kind, working_dir, status, prepared_at, configured_json)
      VALUES (?, 'bot-1', ?, 1, 'pi', '/workspace', 'prepared', ?, ?)`);
    for (let i = 1; i <= 100; i++) {
      insert.run(`snapshot-${i}`, created.session.id, i, JSON.stringify({ generation: i }));
    }
    const profile = await invoke('local-db:bots:get', 'bot-1');
    expect(profile.sessions).toHaveLength(1);
    expect(profile.sessions[0].runtimeSnapshot).toMatchObject({
      preparedAt: 100, configured: { generation: 100 },
    });
    expect(h.sqlite!.prepare('SELECT COUNT(*) AS count FROM bot_runtime_snapshots').get())
      .toEqual({ count: 100 });
  });

  it.each(['dash', 'lizi'])('accepts old %s creation payloads as ordinary teammates', async (templateId) => {
    const identitySource = `User-edited ${templateId} identity`;
    const created = await invoke('local-db:bots:create', {
      id: `legacy-${templateId}`, name: templateId, templateId, identitySource,
      avatar: `cindy://avatar/preset/${templateId}`,
      capabilities: { toolsetMode: 'allowlist', toolsets: ['docs'] },
    });
    expect(created).toMatchObject({ identitySource, avatar: `cindy://avatar/preset/${templateId}` });
    expect(created.templateId).toBeUndefined();
    const row = h.sqlite!.prepare('SELECT capabilities_json FROM bot_profile_versions WHERE bot_id = ?')
      .get(`legacy-${templateId}`) as { capabilities_json: string };
    expect(JSON.parse(row.capabilities_json)).toMatchObject({ toolsets: ['docs'] });
    expect(JSON.parse(row.capabilities_json).templateId).toBeUndefined();
  });

  it.each(['dash', 'lizi'])('keeps an existing %s profile, home and canonical chat independent of its retired template', async (templateId) => {
    const id = `existing-${templateId}`;
    const identitySource = `My customized ${templateId} identity`;
    await invoke('local-db:bots:create', { id, name: templateId, identitySource,
      avatar: `cindy://avatar/preset/${templateId}` });
    const readConfig = () => JSON.parse((h.sqlite!.prepare(
      'SELECT capabilities_json FROM bot_profile_versions WHERE bot_id = ? ORDER BY version DESC LIMIT 1',
    ).get(id) as { capabilities_json: string }).capabilities_json);
    h.sqlite!.prepare('UPDATE bot_profile_versions SET capabilities_json = ? WHERE bot_id = ?')
      .run(JSON.stringify({ ...readConfig(), templateId }), id);
    const home = join(h.userDataDir, createHash('sha256').update(h.ownerScopeKey).digest('hex'), 'bots', id);
    mkdirSync(join(home, 'skills', 'my-workflow'), { recursive: true });
    writeFileSync(join(home, 'skills', 'my-workflow', 'SKILL.md'), 'My verified workflow');
    writeFileSync(join(home, 'memories', 'user-preference.md'), 'My stable preference');
    const soulBefore = readFileSync(join(home, 'SOUL.md'), 'utf8');
    const canonical = await invoke('local-db:bots:create-canonical-session', {
      botId: id, expectedCanonicalSessionId: null, expectedProfileVersion: 1,
    });
    await invoke('local-db:bots:list', {});
    const loaded = await invoke('local-db:bots:get', id);
    expect(loaded).toMatchObject({ templateId, identitySource, currentVersion: 1,
      avatar: `cindy://avatar/preset/${templateId}`, canonicalSessionId: canonical.canonicalSessionId });
    expect(readFileSync(join(home, 'SOUL.md'), 'utf8')).toBe(soulBefore);
    expect(readFileSync(join(home, 'skills', 'my-workflow', 'SKILL.md'), 'utf8')).toBe('My verified workflow');
    expect(readFileSync(join(home, 'memories', 'user-preference.md'), 'utf8')).toBe('My stable preference');
    const edited = await invoke('local-db:bots:update', { id, name: `${templateId} renamed` });
    expect(edited).toMatchObject({ templateId, identitySource, canonicalSessionId: canonical.canonicalSessionId });
    expect(readConfig().templateId).toBe(templateId);
  });

  it('keeps a description created at full length editable', async () => {
    const description = '长'.repeat(12000);
    const created = await invoke('local-db:bots:create', { id: 'long-description', name: 'Long', description });
    const edited = await invoke('local-db:bots:update', { id: created.id, description: `${description.slice(1)}改` });
    expect(edited.description).toHaveLength(12000);
    await expect(invoke('local-db:bots:update', { id: created.id, description: `${description}!` }))
      .rejects.toMatchObject({ code: 'INVALID_PARAMS' });
  });

  it('adopts a hand-edited SOUL.md when creating the canonical task from the version the caller saw', async () => {
    const created = await invoke('local-db:bots:create', { id: 'file-first', name: 'File First', identitySource: 'Original identity' });
    const home = join(h.userDataDir, createHash('sha256').update(h.ownerScopeKey).digest('hex'), 'bots', created.id);
    writeFileSync(join(home, 'SOUL.md'), 'Identity written in an editor\n');
    await invoke('local-db:bots:update', { id: created.id, name: 'File First 2', expectedVersion: 1 });
    await expect(invoke('local-db:bots:create-canonical-session', {
      botId: created.id, expectedCanonicalSessionId: null, expectedProfileVersion: 1,
    })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

    const current = (await invoke('local-db:bots:get', created.id)).currentVersion as number;
    writeFileSync(join(home, 'SOUL.md'), 'Identity written again\n');
    const canonical = await invoke('local-db:bots:create-canonical-session', {
      botId: created.id, expectedCanonicalSessionId: null, expectedProfileVersion: current,
    });
    expect(canonical.canonicalSessionId).toBeTruthy();
    const loaded = await invoke('local-db:bots:get', created.id);
    expect(loaded.currentVersion).toBe(current + 1);
    expect(loaded.identitySource).toContain('Identity written again');
  });

  it('adopts a kept hand-edited USER.md in the same reconcile that re-seeds a missing SOUL.md', async () => {
    const created = await invoke('local-db:bots:create', {
      id: 'partial-home', name: 'Partial Home', identitySource: 'Stored identity',
      userContextSource: 'Stored user context',
    });
    const home = join(h.userDataDir, createHash('sha256').update(h.ownerScopeKey).digest('hex'), 'bots', created.id);
    rmSync(join(home, 'SOUL.md'));
    writeFileSync(join(home, 'memories', 'USER.md'), 'User context written in an editor');
    const canonical = await invoke('local-db:bots:create-canonical-session', {
      botId: created.id, expectedCanonicalSessionId: null, expectedProfileVersion: 1,
    });
    expect(canonical.canonicalSessionId).toBeTruthy();
    const loaded = await invoke('local-db:bots:get', created.id);
    expect(loaded).toMatchObject({
      currentVersion: 2, identitySource: 'Stored identity', userContextSource: 'User context written in an editor',
    });
    expect(readFileSync(join(home, 'SOUL.md'), 'utf8')).toBe('Stored identity');
  });

  it('seeds a missing SOUL.md from the database on a filesystem without hard links, without deriving', async () => {
    const created = await invoke('local-db:bots:create', {
      id: 'no-hardlinks', name: 'No Hardlinks', identitySource: 'Stored identity',
      userContextSource: 'Stored user context',
    });
    const home = join(h.userDataDir, createHash('sha256').update(h.ownerScopeKey).digest('hex'), 'bots', created.id);
    rmSync(join(home, 'SOUL.md'));
    const link = vi.spyOn(fsPromises, 'link').mockRejectedValue(Object.assign(new Error('EPERM'), { code: 'EPERM' }));
    try {
      const canonical = await invoke('local-db:bots:create-canonical-session', {
        botId: created.id, expectedCanonicalSessionId: null, expectedProfileVersion: 1,
      });
      expect(canonical.canonicalSessionId).toBeTruthy();
    } finally {
      link.mockRestore();
    }
    expect(await invoke('local-db:bots:get', created.id)).toMatchObject({
      currentVersion: 1, identitySource: 'Stored identity', userContextSource: 'Stored user context',
    });
    expect(readFileSync(join(home, 'SOUL.md'), 'utf8')).toBe('Stored identity');
    expect(readFileSync(join(home, 'memories', 'USER.md'), 'utf8')).toBe('Stored user context');
  });

  it('seeds a never-created Bot Home on an unrelated save without touching an existing one', async () => {
    const created = await invoke('local-db:bots:create', {
      id: 'legacy-home', name: 'Legacy Home', identitySource: 'Stored identity',
      userContextSource: 'Stored user context',
    });
    const home = join(h.userDataDir, createHash('sha256').update(h.ownerScopeKey).digest('hex'), 'bots', created.id);
    rmSync(join(home, 'SOUL.md'));
    rmSync(join(home, 'memories', 'USER.md'));
    await invoke('local-db:bots:update', { id: created.id, pinned: true });
    expect(readFileSync(join(home, 'SOUL.md'), 'utf8').trim()).toBe('Stored identity');
    expect(readFileSync(join(home, 'memories', 'USER.md'), 'utf8').trim()).toBe('Stored user context');

    rmSync(join(home, 'SOUL.md'));
    writeFileSync(join(home, 'memories', 'USER.md'), 'User context written in an editor\n');
    await invoke('local-db:bots:update', { id: created.id, pinned: false });
    expect(readFileSync(join(home, 'SOUL.md'), 'utf8').trim()).toBe('Stored identity');
    expect(readFileSync(join(home, 'memories', 'USER.md'), 'utf8')).toBe('User context written in an editor\n');
  });

  it('keeps hand-edited SOUL.md and USER.md through unrelated profile saves', async () => {
    const created = await invoke('local-db:bots:create', {
      id: 'hand-edited', name: 'Hand Edited', identitySource: 'Original identity',
      userContextSource: 'Original user context',
    });
    const home = join(h.userDataDir, createHash('sha256').update(h.ownerScopeKey).digest('hex'), 'bots', created.id);
    writeFileSync(join(home, 'SOUL.md'), 'Identity written in an editor\n');
    writeFileSync(join(home, 'memories', 'USER.md'), 'User context written in an editor\n');

    await invoke('local-db:bots:update', { id: created.id, pinned: true });
    await invoke('local-db:bots:update', { id: created.id, hidden: true });
    await invoke('local-db:bots:update', { id: created.id, hidden: false, name: 'Renamed' });
    await invoke('local-db:bots:update', { id: created.id, capabilities: { permissions: 'auto' } });
    expect(readFileSync(join(home, 'SOUL.md'), 'utf8')).toBe('Identity written in an editor\n');
    expect(readFileSync(join(home, 'memories', 'USER.md'), 'utf8')).toBe('User context written in an editor\n');

    await invoke('local-db:bots:update', { id: created.id, identitySource: 'Identity from settings' });
    expect(readFileSync(join(home, 'SOUL.md'), 'utf8').trim()).toBe('Identity from settings');
    expect(readFileSync(join(home, 'memories', 'USER.md'), 'utf8')).toBe('User context written in an editor\n');
    writeFileSync(join(home, 'SOUL.md'), 'Identity edited again\n');
    await invoke('local-db:bots:update', { id: created.id, userContextSource: 'Context from settings' });
    expect(readFileSync(join(home, 'memories', 'USER.md'), 'utf8').trim()).toBe('Context from settings');
    expect(readFileSync(join(home, 'SOUL.md'), 'utf8')).toBe('Identity edited again\n');
  });

  it('still recognizes an unchanged legacy Cindy without rewriting its identity', async () => {
    await invoke('local-db:bots:create', { id: 'legacy-cindy', name: 'Cindy',
      identitySource: BOT_TEMPLATE_PRESET_IDENTITIES.cindy });
    const loaded = await invoke('local-db:bots:get', 'legacy-cindy');
    expect(loaded).toMatchObject({ templateId: 'cindy', identitySource: BOT_TEMPLATE_PRESET_IDENTITIES.cindy, currentVersion: 1 });
  });

  it('rejects an unknown template before creating a profile', async () => {
    await expect(
      invoke('local-db:bots:create', {
        id: 'bot-unknown-template',
        name: 'Unknown',
        templateId: 'designer',
      }),
    ).rejects.toThrow('未知的伙伴模板');
    expect(
      h.sqlite!.prepare('SELECT id FROM bot_profiles WHERE id = ?').get('bot-unknown-template'),
    ).toBeUndefined();
  });

  it('prepares one original welcome only after a native import has saved its identity', async () => {
    const invitation = await import('../../../maker-ipc/botInvitation');
    const queued = vi.spyOn(invitation, 'queueBotInvitation').mockImplementation(() => {});
    try {
      await invoke('local-db:bots:create', { id: 'native-welcome', name: 'Native package', identitySource: 'Saved package identity', prepareInvitation: false });
      expect(queued).not.toHaveBeenCalled();
      await prepareImportedBotInvitation('native-welcome', 'native-request', 'zh-CN');
      const profile = await invoke('local-db:bots:get', 'native-welcome');
      expect(profile.identitySource).toBe('Saved package identity');
      expect(profile.invitation).toMatchObject({ stage: 'welcome' });
      const version = h.sqlite!.prepare('SELECT capabilities_json FROM bot_profile_versions WHERE bot_id = ? AND version = ?').get('native-welcome', profile.currentVersion) as { capabilities_json: string };
      expect(JSON.parse(version.capabilities_json).invitation).toMatchObject({ id: 'import-welcome:native-request', stage: 'welcome', locale: 'zh-CN' });
      expect(queued).toHaveBeenCalledTimes(1);
      await prepareImportedBotInvitation('native-welcome', 'native-request', 'en');
      expect(queued).toHaveBeenCalledTimes(1);
      expect((await invoke('local-db:bots:get', 'native-welcome')).currentVersion).toBe(profile.currentVersion);
    } finally { queued.mockRestore(); }
  });

  it('refuses to prepare a native welcome after deletion or archival', async () => {
    const invitation = await import('../../../maker-ipc/botInvitation');
    const queued = vi.spyOn(invitation, 'queueBotInvitation').mockImplementation(() => {});
    try {
      await expect(prepareImportedBotInvitation('missing-native', 'native-request')).rejects.toThrow('[NOT_FOUND]');
      await invoke('local-db:bots:create', { id: 'archived-native', name: 'Archived native', prepareInvitation: false });
      h.sqlite!.prepare("UPDATE bot_profiles SET status = 'archived' WHERE id = ?").run('archived-native');
      await expect(prepareImportedBotInvitation('archived-native', 'native-request')).rejects.toThrow('[NOT_FOUND]');
      expect(queued).not.toHaveBeenCalled();
    } finally { queued.mockRestore(); }
  });

  it.each([true, false])('publishes a rename when black cat support is %s', async supportsBlackCat => {
    const { readCompanionActorProfile, publishCompanionActorProfile } = await import('../../../companion-cloud/actorProfile');
    const { restoreCloudAvatar } = await import('../../../companion-cloud/avatarRestore');
    const imageFetch = await import('../../../im/publicImageFetch');
    const download = vi.spyOn(imageFetch, 'fetchPublicImageBytes').mockRejectedValue(new Error('remote image request failed: HTTP 404'));
    try {
      const cloudAvatar = 'https://cdn.example/old.png';
      const cloudSource = 'a'.repeat(64);
      const actor = { id: 'cloud-actor', name: 'Restored buddy', avatar: cloudAvatar, avatarSource: cloudSource };
      const restored = await restoreCloudAvatar(cloudAvatar);
      expect(restored).toEqual({ portable: '🤖', fallback: true });
      if (!('portable' in restored)) throw new Error('Expected a portable fallback');
      const bot = await createBotProfile({ name: actor.name, avatar: restored.portable }, { avatarFallback: restored.fallback });
      const cat = 'cindy://avatar/live/blackcat';
      await invoke('local-db:bots:update', { id: bot.id, avatar: cat, expectedAvatar: '🦊' });
      expect(await readCompanionActorProfile(bot.id)).toMatchObject({ keepCloudAvatar: true, profile: { avatar: '🤖' } });

      await invoke('local-db:bots:update', { id: bot.id, avatar: cat, name: 'Renamed buddy' });
      const { api, calls } = fakeApi(() => ({}));
      const saved = await readCompanionActorProfile(bot.id);
      expect(saved).toMatchObject({ keepCloudAvatar: false, profile: { avatar: cat } });
      const publishInput = {
        actor, ...saved, api, supportsLiveBlackCat: supportsBlackCat, assertCurrent() {}, readAvatar: vi.fn(), uploadAvatar: vi.fn(),
      };
      await publishCompanionActorProfile(publishInput);
      await publishCompanionActorProfile(publishInput);
      expect(calls).toEqual([{
        route: '/actors/cloud-actor/profile', method: 'POST',
        data: { name: 'Renamed buddy', avatar: supportsBlackCat ? cat : cloudAvatar, avatarSource: supportsBlackCat ? null : cloudSource },
        actorId: undefined,
      }]);
      expect(actor).toMatchObject({ name: 'Renamed buddy', avatar: supportsBlackCat ? cat : cloudAvatar });
      if (supportsBlackCat) await expect(restoreCloudAvatar(actor.avatar)).resolves.toEqual({ portable: cat });
      expect(download).toHaveBeenCalledTimes(1);
    } finally { download.mockRestore(); }
  });

  it('does not retry an unrelated companion profile rejection with the old avatar', async () => {
    const { publishCompanionActorProfile } = await import('../../../companion-cloud/actorProfile');
    const actor = { id: 'cloud-actor', name: 'Previous name', avatar: 'https://cdn.example/old.png' };
    const error = Object.assign(new Error('INVALID_INPUT'), { status: 400, details: [{ path: ['name'], code: 'too_big' }] });
    const { api, calls } = fakeApi(() => { throw error; });
    await expect(publishCompanionActorProfile({
      actor, profile: { id: 'bot-1', displayName: 'New name', avatar: 'cindy://avatar/live/blackcat' }, keepCloudAvatar: false,
      api, supportsLiveBlackCat: true, assertCurrent() {}, readAvatar: vi.fn(), uploadAvatar: vi.fn(),
    })).rejects.toBe(error);
    expect(actor.name).toBe('Previous name');
    expect(calls).toHaveLength(1);
  });

  it('preserves cloud fallback provenance across ordinary edits and releases it on image selection', async () => {
    const created = await createBotProfile({ name: 'Restored fallback', avatar: '🤖' }, { avatarFallback: true });
    const readProvenance = (botId = created.id) => {
      const row = h.sqlite!.prepare(`SELECT v.capabilities_json AS json FROM bot_profiles p
        JOIN bot_profile_versions v ON v.bot_id = p.id AND v.version = p.current_version WHERE p.id = ?`)
        .get(botId) as { json: string };
      return JSON.parse(row.json).cloudAvatarFallback;
    };
    expect(readProvenance()).toBe(true);
    await updateStoredBotProfile({ id: created.id, name: 'Renamed fallback',
      capabilities: { cloudAvatarFallback: false } });
    expect(readProvenance()).toBe(true);
    await updateStoredBotProfile({ id: created.id, avatar: '🦊' }, undefined, undefined, { avatarFallback: false });
    expect(readProvenance()).toBeUndefined();
    await updateStoredBotProfile({ id: created.id, avatar: '🤖' }, undefined, undefined, { avatarFallback: true });
    expect(readProvenance()).toBe(true);
    const original = await createBotProfile({ name: 'Real image source' });
    const image = { buffer: readFileSync(resolveSafe(original.avatar).absPath), mimeType: 'image/png' };
    await expect(setBotProfileAvatar(created.id, image, 0)).rejects.toThrow('PRECONDITION_FAILED');
    expect(readProvenance()).toBe(true);
    const updated = await setBotProfileAvatar(created.id, image);
    expect(updated.avatar).toBe(original.avatar);
    expect(readProvenance()).toBeUndefined();
    await updateStoredBotProfile({ id: created.id, capabilities: { cloudAvatarFallback: true } });
    expect(readProvenance()).toBeUndefined();
    const untrusted = await createBotProfile({ name: 'Ordinary emoji', avatar: '🤖', capabilities: { cloudAvatarFallback: true } });
    expect(readProvenance(untrusted.id)).toBeUndefined();
  });

  it('changes the cloud sync switch only through its own trusted write', async () => {
    const created = await createBotProfile({ name: 'Kept local', avatar: '🤖', capabilities: { cloudSync: false } });
    const read = () => {
      const row = h.sqlite!.prepare(`SELECT v.capabilities_json AS json FROM bot_profiles p
        JOIN bot_profile_versions v ON v.bot_id = p.id AND v.version = p.current_version WHERE p.id = ?`)
        .get(created.id) as { json: string };
      const config = JSON.parse(row.json) as Record<string, unknown>;
      return { cloudSync: config.cloudSync, cloudSyncSince: config.cloudSyncSince };
    };
    expect(read()).toEqual({ cloudSync: undefined, cloudSyncSince: undefined });
    await updateStoredBotProfile({ id: created.id }, undefined, undefined, { cloudSync: { enabled: false, at: 10 } });
    expect(read()).toEqual({ cloudSync: false, cloudSyncSince: undefined });
    await updateStoredBotProfile({ id: created.id, name: 'Still local', capabilities: { cloudSync: true, cloudSyncSince: 1, memory: true } });
    expect(read()).toEqual({ cloudSync: false, cloudSyncSince: undefined });
    await updateStoredBotProfile({ id: created.id }, undefined, undefined, { cloudSync: { enabled: true, at: 20 } });
    expect(read()).toEqual({ cloudSync: undefined, cloudSyncSince: 20 });
    await updateStoredBotProfile({ id: created.id, capabilities: { cloudSync: false } });
    expect(read()).toEqual({ cloudSync: undefined, cloudSyncSince: 20 });
  });

  it('creates a real gallery portrait when the shared tool entry receives only a name', async () => {
    const { createBotProfile } = await import('../bots');
    const created = await createBotProfile({ name: 'Name only' });
    expect(created.avatar).toMatch(/^cindy-media:\/\/blobs\/[a-f0-9]{64}\.png$/);
    const sharp = (await import('sharp')).default;
    const stored = readFileSync(resolveSafe(created.avatar).absPath);
    expect(await sharp(stored).metadata()).toMatchObject({ width: 256, height: 256 });
    expect(h.sqlite!.prepare('SELECT hash, ref_kind FROM media_refs WHERE ref_id = ?').get(created.id))
      .toEqual({ hash: createHash('sha256').update(stored).digest('hex'), ref_kind: 'bot-avatar' });
    const next = await createBotProfile({ name: 'Another name' });
    expect(next.avatar).not.toBe(created.avatar);
    expect((await invoke('local-db:bots:get', created.id)).avatar).toBe(created.avatar);
  });

  it.each(['available', 'implicit', 'disconnected', 'deleted'])('advertises a live mobile creation default: %s', async state => {
    const { botRemoteManagement } = await import('../botRemoteManagement');
    const route: BotModelRoute = { harness: 'pi', providerId: state === 'implicit' ? null : 'xd', model: 'z-ai/glm-5.3-flash', effort: 'high', fastMode: false };
    const readDefault = vi.spyOn(modelSettings, 'readEffectiveBotModelChain').mockResolvedValue([route]);
    try {
      if (state === 'disconnected') h.providers[0]!.connected = false;
      if (state === 'deleted') h.providers = [];
      const resource = await botRemoteManagement.getEditor({ controllerDeviceId: 'mobile-default-test' }, 'create', 'en');
      const data = resource.blocks?.find(block => block.id === 'create')?.data as { creationModelChain: string };
      expect(data.creationModelChain)
        .toBe(JSON.stringify((state === 'available' || state === 'implicit') ? [{ ...route, providerId: 'xd' }] : []));
      expect(await modelSettings.readEffectiveBotModelChain({})).toEqual([route]);
    } finally { readDefault.mockRestore(); }
  });

  it.each(['disconnected', 'deleted', 'empty'])('rechecks a mobile default that becomes %s after the form loads', async state => {
    const { botRemoteManagement } = await import('../botRemoteManagement');
    const context = { controllerDeviceId: 'mobile-stale-default' };
    const route: BotModelRoute = { harness: 'pi', providerId: 'xd', model: 'z-ai/glm-5.3-flash', effort: 'high', fastMode: false };
    const readDefault = vi.spyOn(modelSettings, 'readEffectiveBotModelChain').mockResolvedValue([route]);
    try {
      const resource = await botRemoteManagement.getEditor(context, 'create', 'en');
      const before = h.sqlite!.prepare('SELECT id FROM bot_profiles').all();
      if (state === 'disconnected') h.providers[0]!.connected = false;
      if (state === 'deleted') h.providers = [];
      if (state === 'empty') readDefault.mockResolvedValue([]);
      const sharp = (await import('sharp')).default;
      const bytes = await sharp(resolve(__dirname, '../../../../renderer/assets/bot-presets/cindy.png')).resize(256, 256).jpeg({ quality: 80 }).toBuffer();
      const { __testing: transport } = await import('../../../device-link/remoteResourcesCore');
      await expect(botRemoteManagement.invoke(context, {
        collectionId: 'teammates', resourceRef: resource.ref, actionId: resource.actions![0].id,
        client: { protocolVersion: 1, primitives: ['form'], locale: 'en' },
        input: { name: 'Stale default', avatarImageBase64: bytes.toString('base64'), requestId: 'stale-default-intent-001' },
      }).catch(transport.rethrowRegistryError)).rejects.toMatchObject({ code: 'INVALID_PARAMS', message: '[INVALID_PARAMS] Model route unavailable' });
      expect(h.sqlite!.prepare('SELECT id FROM bot_profiles').all()).toEqual(before);
    } finally { readDefault.mockRestore(); }
  });

  it('reconciles mobile creation after a lost receipt without bypassing invitation preparation', async () => {
    const { botRemoteManagement } = await import('../botRemoteManagement');
    const sharp = (await import('sharp')).default;
    const bytes = await sharp(resolve(__dirname, '../../../../renderer/assets/bot-presets/cindy.png')).resize(256, 256).jpeg({ quality: 80 }).toBuffer();
    const context = { controllerDeviceId: 'mobile-creation-test' };
    const client = { protocolVersion: 1, primitives: ['form'], locale: 'zh-CN' };
    const input = { name: '手机创建的伙伴', avatarImageBase64: bytes.toString('base64'), requestId: 'mobile-creation-intent-001' };
    const submit = async (intent = input) => {
      const resource = await botRemoteManagement.getEditor(context, 'create', 'zh-CN');
      return botRemoteManagement.invoke(context, { collectionId: 'teammates', resourceRef: resource.ref, actionId: resource.actions![0].id, client, input: intent });
    };
    h.sqlite!.exec('CREATE TEMP TABLE creation_writes (id TEXT); CREATE TEMP TRIGGER count_creates AFTER INSERT ON bot_profiles BEGIN INSERT INTO creation_writes VALUES (NEW.id); END');
    const writes = () => h.sqlite!.prepare('SELECT id FROM creation_writes ORDER BY rowid').all();
    const first = await submit();
    const target = first.effects.find(effect => effect.kind === 'navigate');
    if (target?.kind !== 'navigate' || target.target.kind !== 'resource') throw Error('Missing creation receipt');
    const botId = target.target.ref.id;
    const profile = await invoke('local-db:bots:get', botId);
    expect(profile.canonicalSessionId).toBeUndefined();
    expect(profile.invitation).toMatchObject({ stage: 'skills' });
    const preparing = await botRemoteManagement.getInvitation(context, botId);
    expect(preparing.blocks).toContainEqual(expect.objectContaining({ id: 'invitation', data: { stage: 'skills' } }));
    expect(preparing.links).toEqual([]);
    expect(readFileSync(resolveSafe(profile.avatar).absPath)).toEqual(bytes);
    h.providers[0]!.connected = false;
    try { expect(await submit()).toEqual(first); }
    finally { h.providers[0]!.connected = true; }
    expect(writes()).toEqual([{ id: botId }]);
    const { __testing: transport } = await import('../../../device-link/remoteResourcesCore');
    await expect(submit({ ...input, requestId: 'another-request-001' }).catch(transport.rethrowRegistryError))
      .rejects.toMatchObject({ code: 'ALREADY_EXISTS' });
    expect(writes()).toEqual([{ id: botId }]);
    const renamed = await submit({ ...input, name: '改名后的伙伴', requestId: 'renamed-request-001' });
    const opened = renamed.effects.find(effect => effect.kind === 'navigate');
    if (opened?.kind !== 'navigate' || opened.target.kind !== 'resource') throw Error('Missing renamed buddy');
    expect(opened.target.ref.id).not.toBe(botId);
    expect(writes()).toEqual([{ id: botId }, { id: opened.target.ref.id }]);
    expect((await invoke('local-db:bots:get', botId)).invitation.stage).toBe('skills');
    h.sqlite!.prepare("UPDATE bot_profile_versions SET capabilities_json = json_set(capabilities_json, '$.invitation.stage', 'failed') WHERE bot_id = ?").run(botId);
    const failed = await botRemoteManagement.getInvitation(context, botId);
    const invitation = await import('../../../maker-ipc/botInvitation');
    const queued = vi.spyOn(invitation, 'queueBotInvitation').mockImplementation(() => {});
    try {
      await botRemoteManagement.invoke(context, { collectionId: 'teammates', resourceRef: failed.ref, actionId: failed.actions![0].id, client });
      expect(queued).toHaveBeenCalledWith(botId, expect.objectContaining({ createCanonicalSession: expect.any(Function) }), true);
    } finally { queued.mockRestore(); }
    const staleRetry = await botRemoteManagement.getInvitation(context, botId);
    h.sqlite!.prepare("UPDATE bot_profile_versions SET capabilities_json = json_set(capabilities_json, '$.invitation.stage', 'ready') WHERE bot_id = ?").run(botId);
    await expect(botRemoteManagement.invoke(context, { collectionId: 'teammates', resourceRef: staleRetry.ref, actionId: staleRetry.actions![0].id, client })).rejects.toThrow('Resource changed');
    await submit();
    const ready = await invoke('local-db:bots:get', botId);
    expect(ready.canonicalSessionId).toBeTruthy();
    await updateStoredBotProfile({ id: botId, name: '后来在电脑上改的名字' });
    expect(await submit()).toEqual(first);
    expect(await invoke('local-db:bots:get', botId)).toMatchObject({ name: '后来在电脑上改的名字', canonicalSessionId: ready.canonicalSessionId });
    expect(h.sqlite!.prepare('SELECT id FROM bot_profiles WHERE id = ?').all(botId)).toHaveLength(1);
  });

  it('allows creating and renaming an ordinary Cindy after the old Cindy is deleted', async () => {
    await invoke('local-db:bots:create', { id: 'removed-cindy', name: 'Cindy', templateId: 'cindy' });
    h.sqlite!.prepare("UPDATE bot_profiles SET status = 'archived' WHERE id = 'removed-cindy'").run();
    await h.tx!('bots.deleteProfile', { botId: 'removed-cindy', sessionIds: [], keepTaskHistory: true, at: Date.now() });
    const bytes = readFileSync(resolve(__dirname, '../../../../renderer/assets/bot-presets/cindy.png'));
    const created = await invoke('local-db:bots:create', {
      id: 'new-cindy', name: 'Cindy', avatarImageBase64: bytes.toString('base64'),
    });
    expect(created.id).toBe('new-cindy');
    expect(created.templateId).toBeUndefined();
    await invoke('local-db:bots:update', { id: 'new-cindy', name: 'Another name' });
    const renamed = await invoke('local-db:bots:update', { id: 'bot-1', name: ' cindy ' });
    expect(renamed.name.trim()).toBe('cindy');
    expect(renamed.templateId).toBeUndefined();
  });

  it('saves a chosen Cindy portrait without changing the existing identity or canonical chat', async () => {
    h.showOpenDialog.mockClear();
    const canonical = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 1,
    });
    const before = await invoke('local-db:bots:get', 'bot-1');
    const bytes = readFileSync(resolve(__dirname, '../../../../renderer/assets/bot-presets/cindy.png'));
    const result = await invoke('local-db:bots:choose-avatar', {
      botId: 'bot-1', avatarImageBase64: bytes.toString('base64'),
    });
    expect(result.canceled).toBe(false);
    expect(result.profile).toMatchObject({ name: before.name, identitySource: before.identitySource,
      canonicalSessionId: canonical.canonicalSessionId, capabilities: before.capabilities });
    expect(result.profile.templateId).toBe(before.templateId);
    expect(readFileSync(resolveSafe(result.profile.avatar).absPath)).toEqual(bytes);
    expect(h.showOpenDialog).not.toHaveBeenCalled();
    expect(h.sqlite!.prepare("SELECT ref_id, ref_kind FROM media_refs WHERE ref_id = 'bot-1'").all())
      .toEqual([{ ref_id: 'bot-1', ref_kind: 'bot-avatar' }]);
  });

  it('rejects a chosen avatar when expectedAvatar no longer matches the stored avatar', async () => {
    h.showOpenDialog.mockClear();
    const storedAvatar = `cindy-media://blobs/${'0f3c2a9b'.repeat(8)}.png`;
    h.sqlite!.prepare("UPDATE bot_profiles SET avatar = ? WHERE id = 'bot-1'").run(storedAvatar);
    const before = await invoke('local-db:bots:get', 'bot-1');
    expect(before.avatar).toBe(storedAvatar);
    const bytes = readFileSync(resolve(__dirname, '../../../../renderer/assets/bot-presets/cindy.png'));
    await expect(invoke('local-db:bots:choose-avatar', {
      botId: 'bot-1',
      avatarImageBase64: bytes.toString('base64'),
      expectedAvatar: `cindy-media://blobs/${'ab'.repeat(32)}.png`,
    })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(await invoke('local-db:bots:get', 'bot-1')).toEqual(before);
    expect(h.showOpenDialog).not.toHaveBeenCalled();
  });

  it('writes a chosen avatar when expectedAvatar matches the stored avatar', async () => {
    const storedAvatar = `cindy-media://blobs/${'0f3c2a9b'.repeat(8)}.png`;
    h.sqlite!.prepare("UPDATE bot_profiles SET avatar = ? WHERE id = 'bot-1'").run(storedAvatar);
    const before = await invoke('local-db:bots:get', 'bot-1');
    expect(before.avatar).toBe(storedAvatar);
    const bytes = readFileSync(resolve(__dirname, '../../../../renderer/assets/bot-presets/cindy.png'));
    const result = await invoke('local-db:bots:choose-avatar', {
      botId: 'bot-1',
      avatarImageBase64: bytes.toString('base64'),
      expectedAvatar: before.avatar,
    });
    expect(result.canceled).toBe(false);
    expect(result.profile.avatar).not.toBe(storedAvatar);
    expect(readFileSync(resolveSafe(result.profile.avatar).absPath)).toEqual(bytes);
  });

  it('rejects a non-string expectedAvatar before reading or writing avatar bytes', async () => {
    h.showOpenDialog.mockClear();
    const before = await invoke('local-db:bots:get', 'bot-1');
    await expect(invoke('local-db:bots:choose-avatar', {
      botId: 'bot-1',
      expectedAvatar: 42,
    })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect(await invoke('local-db:bots:get', 'bot-1')).toEqual(before);
    expect(h.showOpenDialog).not.toHaveBeenCalled();
  });

  it.each(['not base64', Buffer.from('not an image').toString('base64'), ''])('rejects invalid avatar bytes %j without a native dialog or profile change', async avatarImageBase64 => {
    h.showOpenDialog.mockClear();
    const before = await invoke('local-db:bots:get', 'bot-1');
    await expect(invoke('local-db:bots:choose-avatar', { botId: 'bot-1', avatarImageBase64 }))
      .rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect(await invoke('local-db:bots:get', 'bot-1')).toEqual(before);
    expect(h.showOpenDialog).not.toHaveBeenCalled();
  });

  it('prepares a Bot avatar source in local mode without a profile write', async () => {
    h.ownerScopeKey = 'local:fixture:1';
    const filePath = resolve(__dirname, '../../../../renderer/assets/bot-presets/cindy.png');
    h.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [filePath] });
    const before = await invoke('local-db:bots:get', 'bot-1');
    const source = await invoke('local-db:bots:choose-avatar-source', undefined);
    expect(source).toEqual({ canceled: false, previewDataUrl: `data:image/png;base64,${readFileSync(filePath).toString('base64')}` });
    expect(await invoke('local-db:bots:get', 'bot-1')).toEqual(before);
  });

  it('prepares and saves an animated GIF buddy avatar with its original bytes', async () => {
    h.ownerScopeKey = 'local:fixture:1';
    const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
    const filePath = join(h.userDataDir, 'companion-avatar.gif');
    writeFileSync(filePath, gif);
    try {
      h.showOpenDialog.mockClear();
      h.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [filePath] });
      const source = await invoke('local-db:bots:choose-avatar-source', undefined);
      expect(h.showOpenDialog).toHaveBeenCalledWith(expect.objectContaining({
        filters: [expect.objectContaining({ extensions: expect.arrayContaining(['png', 'jpg', 'jpeg', 'webp', 'gif']) })],
      }));
      expect(source).toEqual({ canceled: false, previewDataUrl: `data:image/gif;base64,${gif.toString('base64')}` });

      h.showOpenDialog.mockClear();
      h.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [filePath] });
      const saved = await invoke('local-db:bots:choose-avatar', { botId: 'bot-1' });
      expect(h.showOpenDialog).toHaveBeenCalledWith(expect.objectContaining({
        filters: [expect.objectContaining({ extensions: expect.arrayContaining(['png', 'jpg', 'jpeg', 'webp', 'gif']) })],
      }));
      expect(saved.canceled).toBe(false);
      expect(saved.profile.avatar).toMatch(/\.gif$/);
      expect(readFileSync(resolveSafe(saved.profile.avatar).absPath)).toEqual(gif);
    } finally {
      rmSync(filePath, { force: true });
    }
  });

  it('publishes a saved GIF buddy avatar to the cloud actor profile', async () => {
    const { readCompanionActorProfile, publishCompanionActorProfile } = await import('../../../companion-cloud/actorProfile');
    const { readFile: readMedia } = await import('../../../cindy-media/blobStore.desktop');
    h.ownerScopeKey = 'local:fixture:1';
    const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
    const filePath = join(h.userDataDir, 'companion-avatar-publish.gif');
    writeFileSync(filePath, gif);
    try {
      h.showOpenDialog.mockClear();
      h.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [filePath] });
      const saved = await invoke('local-db:bots:choose-avatar', { botId: 'bot-1' });
      expect(saved.profile.avatar).toMatch(/\.gif$/);
      const profile = await readCompanionActorProfile('bot-1');
      const name = profile.profile.displayName;
      const actor = { id: 'cloud-actor', name, avatar: 'https://cdn.example/old.png', avatarSource: 'old-image' };
      const { api, calls } = fakeApi(() => ({}));
      const uploaded: Array<{ mimeType: string; byteLength: number }> = [];
      await publishCompanionActorProfile({
        actor,
        ...profile,
        api,
        assertCurrent() {},
        readAvatar: readMedia,
        async uploadAvatar(media) {
          uploaded.push({ mimeType: media.mimeType, byteLength: media.buffer.byteLength });
          return 'https://cdn.example/companion.gif';
        },
      });
      expect(uploaded).toEqual([{ mimeType: 'image/gif', byteLength: gif.byteLength }]);
      expect(calls).toContainEqual({
        route: '/actors/cloud-actor/profile', method: 'POST',
        data: { name, avatar: 'https://cdn.example/companion.gif', avatarSource: expect.any(String) },
        actorId: undefined,
      });
      expect(actor).toMatchObject({ name, avatar: 'https://cdn.example/companion.gif' });
    } finally {
      rmSync(filePath, { force: true });
    }
  });

  it('rejects an untrusted source chooser before opening a file dialog', async () => {
    h.showOpenDialog.mockClear();
    vi.mocked(assertTrustedAppRendererEvent).mockImplementationOnce(() => { throw new Error('untrusted'); });
    await expect(invoke('local-db:bots:choose-avatar-source', undefined)).rejects.toThrow('untrusted');
    expect(h.showOpenDialog).not.toHaveBeenCalled();
  });

  it('discards a source chooser result after changing owners', async () => {
    h.showOpenDialog.mockImplementationOnce(async () => {
      h.ownerScopeKey = 'another-owner';
      return { canceled: true, filePaths: [] };
    });
    await expect(invoke('local-db:bots:choose-avatar-source', undefined)).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  });

  it('retains the old host file chooser when no gallery bytes are supplied', async () => {
    h.showOpenDialog.mockClear();
    await expect(invoke('local-db:bots:choose-avatar', { botId: 'bot-1' })).resolves.toEqual({ canceled: true });
    expect(h.showOpenDialog).toHaveBeenCalledOnce();
  });

  it('retains copied image bytes through an independent media ref after the source is deleted', async () => {
    const { createBotProfile } = await import('../bots');
    const source = await createBotProfile({ name: 'Original portrait' });
    const bytes = readFileSync(resolveSafe(source.avatar).absPath);
    const copy = await createBotProfile({ name: 'Copied portrait', avatar: source.avatar,
      avatarImageBase64: bytes.toString('base64') });
    expect(copy.avatar).toBe(source.avatar);
    expect(h.sqlite!.prepare('SELECT COUNT(*) AS n FROM media_refs WHERE hash = ?')
      .get(createHash('sha256').update(bytes).digest('hex'))).toEqual({ n: 2 });
    h.sqlite!.prepare("UPDATE bot_profiles SET status = 'archived' WHERE id = ?").run(source.id);
    await h.tx!('bots.deleteProfile', { botId: source.id, sessionIds: [], keepTaskHistory: false, at: Date.now() });
    expect((await invoke('local-db:bots:get', copy.id)).avatar).toBe(source.avatar);
    expect(readFileSync(resolveSafe(copy.avatar).absPath)).toEqual(bytes);
    expect(h.sqlite!.prepare('SELECT ref_id FROM media_refs WHERE hash = ?')
      .all(createHash('sha256').update(bytes).digest('hex'))).toEqual([{ ref_id: copy.id }]);
  });

  it.each(['legacy IPC', 'resource registry'])('provides Cindy on first Mobile entry via %s and shares the receipt after deletion', async entry => {
    const real = await vi.importActual<typeof import('../../../maker-ipc/botDefaultProvisioning')>(
      '../../../maker-ipc/botDefaultProvisioning');
    vi.mocked(provisionDefaultBot).mockImplementation(real.provisionDefaultBot);
    h.sqlite!.prepare('DELETE FROM bot_profiles').run();
    h.ownerScopeKey = `mobile-first-${entry}:1`;
    const legacyList = () => runDeviceLinkInvokeContext(
      { controllerDeviceId: 'mobile-first', channel: 'local-db:bots:list' },
      () => invoke('local-db:bots:list', undefined),
    );
    const { registerBotRemoteResourceProvider } = await import('../botRemoteResourceProvider');
    const { remoteResourceRegistry } = await import('../../../device-link/remoteResourceRegistry');
    registerBotRemoteResourceProvider();
    const mobileList = entry === 'legacy IPC' ? legacyList : async () => {
      const result = await remoteResourceRegistry.list({ controllerDeviceId: 'mobile-first' }, {
        client: { protocolVersion: 1, primitives: ['markdown'] }, collectionId: 'teammates',
      });
      return result.items.map(item => ({ id: item.ref.id, name: item.display.title }));
    };
    const first = await mobileList();
    expect(first).toEqual([expect.objectContaining({ id: 'cindy-default', name: 'Cindy' })]);
    expect(first[0]).not.toHaveProperty('identitySource');
    await invoke('local-db:bots:list', undefined);
    expect(h.sqlite!.prepare('SELECT COUNT(*) AS n FROM bot_profiles').get()).toEqual({ n: 1 });
    h.sqlite!.prepare('DELETE FROM bot_profiles').run();
    await expect(mobileList()).resolves.toEqual([]);
    await expect(invoke('local-db:bots:list', undefined)).resolves.toEqual([]);
  });

  it.each(['legacy IPC', 'resource registry'])('queues committed Cindy before a failed projection on first %s entry', async (entry) => {
    const real = await vi.importActual<typeof import('../../../maker-ipc/botDefaultProvisioning')>(
      '../../../maker-ipc/botDefaultProvisioning');
    vi.mocked(provisionDefaultBot).mockImplementation(real.provisionDefaultBot);
    h.sqlite!.prepare('DELETE FROM bot_profiles').run();
    h.ownerScopeKey = `mobile-projection-failure-${entry}:1`;
    const invitation = await import('../../../maker-ipc/botInvitation');
    const queued = vi.spyOn(invitation, 'queueBotInvitation').mockImplementation(() => {});
    let projectionFailed = false;
    h.listProviders.mockImplementation(async () => {
      if (!projectionFailed && h.sqlite!.prepare("SELECT id FROM bot_profiles WHERE id = 'cindy-default'").get()) {
        expect(queued).toHaveBeenCalledWith('cindy-default', expect.any(Object), false);
        projectionFailed = true;
        throw new Error('Temporary provider projection failure');
      }
      return h.providers;
    });
    try {
      const list: () => Promise<{ id: string }[]> = entry === 'legacy IPC' ? () => runDeviceLinkInvokeContext(
        { controllerDeviceId: 'mobile-first', channel: 'local-db:bots:list' },
        () => invoke('local-db:bots:list', undefined),
      ) : listBotRemoteResourceSources;
      expect((await list()).map(row => row.id)).toEqual(['cindy-default']);
      expect(projectionFailed).toBe(true);
      expect(queued).toHaveBeenCalledTimes(1);
      const stored = h.sqlite!.prepare("SELECT capabilities_json AS config FROM bot_profile_versions WHERE bot_id = 'cindy-default'").get() as { config: string };
      expect(JSON.parse(stored.config).invitation).toMatchObject({ stage: 'skills' });
      expect((await list()).map(row => row.id)).toEqual(['cindy-default']);
      expect(queued).toHaveBeenCalledTimes(1);
    } finally {
      queued.mockRestore();
    }
  });

  it('rejects a remote list when its owner changes during provisioning', async () => {
    vi.mocked(provisionDefaultBot).mockImplementationOnce(async () => { h.ownerScopeKey = 'other:2'; });
    await expect(runDeviceLinkInvokeContext(
      { controllerDeviceId: 'mobile-first', channel: 'local-db:bots:list' },
      () => invoke('local-db:bots:list', undefined),
    )).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  });

  it('allows device-link to read Bot projections without weakening local renderer trust', async () => {
    const list = h.handlers.get('local-db:bots:list');
    const get = h.handlers.get('local-db:bots:get');
    expect(list).toBeTypeOf('function');
    expect(get).toBeTypeOf('function');

    vi.mocked(assertTrustedAppRendererEvent).mockClear();
    await list!({});
    await get!({}, 'bot-1');
    expect(assertTrustedAppRendererEvent).toHaveBeenCalledTimes(2);

    vi.mocked(assertTrustedAppRendererEvent).mockClear();
    const remoteList = await runDeviceLinkInvokeContext(
      { controllerDeviceId: 'mobile-1', channel: 'local-db:bots:list' },
      () => list!({}),
    );
    const remoteGet = await runDeviceLinkInvokeContext(
      { controllerDeviceId: 'mobile-1', channel: 'local-db:bots:get' },
      () => get!({}, 'bot-1'),
    );
    expect(assertTrustedAppRendererEvent).not.toHaveBeenCalled();
    for (const projection of [...(remoteList as any[]), remoteGet]) {
      expect(projection).toMatchObject({
        id: 'bot-1',
        name: 'Release Bot',
      });
      expect(projection).not.toHaveProperty('identitySource');
      expect(projection).not.toHaveProperty('userContextSource');
      expect(projection).not.toHaveProperty('capabilities');
      expect(projection).not.toHaveProperty('hiddenAt');
    }
  });

  it.each(['hidden', 'archived'])('rejects a discovered Bot ID after becoming %s while preserving local recovery', async (state) => {
    const remoteList = () => runDeviceLinkInvokeContext(
      { controllerDeviceId: 'remote-mac', channel: 'local-db:bots:list' },
      () => invoke('local-db:bots:list', undefined),
    );
    const remoteGet = (id: string) => runDeviceLinkInvokeContext(
      { controllerDeviceId: 'remote-mac', channel: 'local-db:bots:get' },
      () => invoke('local-db:bots:get', id),
    );
    const [discovered] = await remoteList() as Array<{ id: string }>;
    await expect(remoteGet(discovered.id)).resolves.toMatchObject({ id: discovered.id });
    if (state === 'hidden') h.sqlite!.prepare('UPDATE bot_profiles SET hidden_at = ? WHERE id = ?').run(200, discovered.id);
    else h.sqlite!.prepare("UPDATE bot_profiles SET status = 'archived' WHERE id = ?").run(discovered.id);
    await expect(remoteList()).resolves.toEqual([]);
    await expect(remoteGet(discovered.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(invoke('local-db:bots:get', discovered.id)).resolves.toMatchObject({ id: discovered.id });
    expect(await invoke('local-db:bots:list', undefined)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: discovered.id }),
    ]));
    h.sqlite!.prepare("UPDATE bot_profiles SET hidden_at = NULL, status = 'active' WHERE id = ?").run(discovered.id);
    await expect(remoteGet(discovered.id)).resolves.toMatchObject({ id: discovered.id });
    expect(await remoteList()).toEqual([expect.objectContaining({ id: discovered.id })]);
  });

  it.each([
    { harness: 'codex', model: 'gpt-5.6-sol', providerId: 'openai', effort: 'xhigh', fastMode: true },
    { harness: 'acp', model: 'chosen', providerId: 'acp-plugin:sample:engine', effort: 'high', fastMode: false },
  ])('saves and reopens the $harness model in the canonical companion chat', async route => {
    const bot = await invoke('local-db:bots:create', {
      id: 'bot-model-profile', name: 'Model Profile Bot',
      capabilities: { ...(route.harness === 'acp' ? { modelChainOverride: [route] } : route), permissions: 'ask' },
    });
    const request = { botId: bot.id, expectedProfileVersion: 1 };
    const created = await invoke('local-db:bots:create-canonical-session', { ...request, expectedCanonicalSessionId: null });
    const reopened = await invoke('local-db:bots:create-canonical-session', { ...request, expectedCanonicalSessionId: created.session.id });
    const { harness, ...model } = route;
    expect(reopened.session).toMatchObject({ id: created.session.id, agentKind: harness, ...model });
    expect((await invoke('local-db:bots:get', bot.id)).capabilities.modelChain).toEqual([route]);
  });

  it.each([
    ['pi', 'z-ai/glm-5.3-flash'],
    ['claude', 'claude-sonnet-4-6'],
    ['codex', 'gpt-5.6-sol'],
  ])('keeps automatic review on the %s canonical task', async (harness, model) => {
    const profile = await invoke('local-db:bots:create', {
      id: `auto-${harness}`, name: 'Auto review companion',
      capabilities: { harness, model, permissions: 'auto' },
    });
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: profile.id, expectedCanonicalSessionId: null, expectedProfileVersion: 1,
    });
    expect(created.session).toMatchObject({ permissionMode: 'auto', agentKind: harness === 'claude' ? 'cc' : harness });
  });

  it.each([
    [undefined, 'auto'],
    ['auto', 'auto'],
    ['ask', 'ask'],
    ['trusted', 'bypassPermissions'],
  ])('creates a canonical task with permission %s mapped to %s', async (permissions, permissionMode) => {
    const profile = await invoke('local-db:bots:create', {
      id: 'bot-permission', name: 'Permission Bot',
      capabilities: permissions ? { permissions } : {},
    });
    expect(profile.capabilities.permissions).toBe(permissions ?? 'auto');
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: profile.id, expectedCanonicalSessionId: null, expectedProfileVersion: 1,
    });
    expect(created.session.permissionMode).toBe(permissionMode);
    h.sqlite!.prepare('UPDATE sessions SET permission_mode = ? WHERE id = ?')
      .run('ask', created.session.id);
    const reopened = await invoke('local-db:bots:create-canonical-session', {
      botId: profile.id, expectedCanonicalSessionId: created.session.id, expectedProfileVersion: 1,
    });
    expect(reopened.session.permissionMode).toBe('ask');
  });

  it('keeps an unconfigured profile but rejects a model-less canonical task', async () => {
    await invoke('local-db:bots:create', {
      id: 'bot-pi-default',
      name: 'Pi Default Bot',
      capabilities: {
        harness: 'pi',
        providerId: null,
        model: '',
        effort: '',
        permissions: 'ask',
      },
    });

    await expect(invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-pi-default',
      expectedCanonicalSessionId: null,
      expectedProfileVersion: 1,
    })).rejects.toThrow('请先连接模型供应商或选择伙伴模型');
  });

  it('repairs a physically missing canonical task using the persisted pointer as its CAS', async () => {
    h.sqlite!.pragma('foreign_keys = OFF');
    h.sqlite!
      .prepare("UPDATE bot_profiles SET canonical_session_id = 'missing-canonical' WHERE id = 'bot-1'")
      .run();
    h.sqlite!.pragma('foreign_keys = ON');

    const repaired = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1',
      expectedCanonicalSessionId: 'missing-canonical',
      expectedProfileVersion: 1,
      recoverMissingOnly: true,
    });

    expect(repaired).toMatchObject({ created: true, canonicalSessionId: 'session-1' });
    expect(
      h.sqlite!.prepare('SELECT canonical_session_id FROM bot_profiles WHERE id = ?').pluck().get('bot-1'),
    ).toBe('session-1');
    expect(
      h.sqlite!
        .prepare('SELECT event_type, payload_json FROM bot_lifecycle_events WHERE session_id = ?')
        .get('session-1'),
    ).toMatchObject({
      event_type: 'canonical-recovered',
      payload_json: expect.stringContaining('missing-canonical'),
    });
  });

  it('never turns a transient canonical read failure into an implicit replacement', async () => {
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1',
      expectedCanonicalSessionId: null,
      expectedProfileVersion: 1,
    });

    await expect(
      invoke('local-db:bots:create-canonical-session', {
        botId: 'bot-1',
        expectedCanonicalSessionId: created.session.id,
        expectedProfileVersion: 1,
        recoverMissingOnly: true,
      }),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(
      h.sqlite!.prepare('SELECT canonical_session_id FROM bot_profiles WHERE id = ?').pluck().get('bot-1'),
    ).toBe(created.session.id);
    expect(
      h.sqlite!.prepare('SELECT status FROM sessions WHERE id = ?').pluck().get(created.session.id),
    ).toBe('active');
  });

  it('reopens the archived main task once with its history and passes the ordinary send guard', async () => {
    const channel = 'local-db:bots:create-canonical-session';
    const profile = { botId: 'bot-1', expectedProfileVersion: 1 };
    const { session } = await invoke(channel, { ...profile, expectedCanonicalSessionId: null });
    const request = { ...profile, expectedCanonicalSessionId: session.id };
    h.sqlite!.prepare(`INSERT INTO messages (id, client_id, session_id, role, content, created_at)
      VALUES ('prior', 'prior', ?, 'user', '"prior message"', 1)`).run(session.id);
    h.sqlite!.prepare("UPDATE sessions SET status = 'archived', archived_at = 2 WHERE id = ?").run(session.id);
    const patchSessionMetaInDb = vi.fn();
    const checkSend = () => restoreArchivedTaskForSend(session.id, {}, {
      patchSessionMetaInDb, captureOwnerScope: () => h.ownerScopeKey, isOwnerScopeCurrent: key => key === h.ownerScopeKey,
    });
    await expect(checkSend()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    await expect(invoke(channel, { ...request, recoverMissingOnly: true }))
      .rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    await expect(invoke(channel, { ...profile, expectedCanonicalSessionId: null }))
      .rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(h.sqlite!.prepare('SELECT status FROM sessions').pluck().get()).toBe('archived');

    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(invoke(channel, request)).resolves.toMatchObject({
        created: false, canonicalSessionId: session.id,
        session: { id: session.id, status: 'active', model: session.model, permissionMode: session.permissionMode },
      });
    }
    await expect(checkSend()).resolves.toBeUndefined();
    expect(patchSessionMetaInDb).not.toHaveBeenCalled();
    expect(h.sqlite!.prepare('SELECT id, archived_at FROM sessions').all()).toEqual([{ id: session.id, archived_at: null }]);
    expect(h.sqlite!.prepare('SELECT session_id, content FROM messages').all())
      .toEqual([{ session_id: session.id, content: '"prior message"' }]);
    expect(h.closeSession).not.toHaveBeenCalled();
  });

  it.each([
    ['profile paused', "UPDATE bot_profiles SET status = 'paused'"],
    ['profile archived', "UPDATE bot_profiles SET status = 'archived'"],
    ['profile updated', 'UPDATE bot_profiles SET current_version = 2'],
    ['pointer cleared', 'UPDATE bot_profiles SET canonical_session_id = NULL'],
    ['link retired', "UPDATE bot_session_links SET role = 'history', archived_at = 3"],
    ['link archived', 'UPDATE bot_session_links SET archived_at = 3'],
    ['link version changed', 'UPDATE bot_session_links SET profile_version = 2'],
    ['task detached', "UPDATE sessions SET source = 'desktop'"],
    ['worker assigned', "UPDATE sessions SET orca_role = 'worker'"],
    ['remote lead assigned', "UPDATE sessions SET orca_remote_lead = 'remote'"],
    ['follow-up closing', 'UPDATE sessions SET side_chat_close_pending = 1'],
    ['owner changed', null],
  ])('does not restore an archived main task after %s during the canonical CAS', async (_, change) => {
    const profile = { botId: 'bot-1', expectedProfileVersion: 1 };
    const { session } = await createBotCanonicalSession({ ...profile, expectedCanonicalSessionId: null });
    h.sqlite!.prepare("UPDATE sessions SET status = 'archived', archived_at = 2 WHERE id = ?").run(session.id);
    const beforeCommit = vi.fn(async () => {
      if (change) h.sqlite!.exec(change);
      else h.ownerScopeKey = 'owner-b:2';
    });
    await expect(createBotCanonicalSession({ ...profile, expectedCanonicalSessionId: session.id }, beforeCommit))
      .rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(beforeCommit).toHaveBeenCalledOnce();
    expect(h.sqlite!.prepare('SELECT id, status, archived_at FROM sessions').all())
      .toEqual([{ id: session.id, status: 'archived', archived_at: 2 }]);
  });

  it('keeps the same healthy main task across dates and long idle periods', async () => {
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1',
      expectedCanonicalSessionId: null,
      expectedProfileVersion: 1,
    });
    h.sqlite!
      .prepare('UPDATE sessions SET created_at = ?, updated_at = ? WHERE id = ?')
      .run(1, 1, created.session.id);

    const reopened = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1',
      expectedCanonicalSessionId: created.session.id,
      expectedProfileVersion: 1,
    });

    expect(reopened).toMatchObject({
      created: false,
      canonicalSessionId: created.session.id,
    });
    expect(h.sqlite!.prepare('SELECT COUNT(*) FROM sessions').pluck().get()).toBe(1);
    expect(
      h.sqlite!
        .prepare("SELECT COUNT(*) FROM bot_session_links WHERE role = 'history'")
        .pluck()
        .get(),
    ).toBe(0);
  });

  it('rejects ordinary canonical creation for an archived Bot', async () => {
    h.sqlite!.prepare("UPDATE bot_profiles SET status = 'archived' WHERE id = 'bot-1'").run();

    await expect(
      invoke('local-db:bots:create-canonical-session', {
        botId: 'bot-1',
        expectedCanonicalSessionId: null,
        expectedProfileVersion: 1,
      }),
    ).rejects.toThrow('archived');
    expect(h.sqlite!.prepare('SELECT COUNT(*) FROM sessions').pluck().get()).toBe(0);
  });

  it('projects durable typed attention into the Bot list', async () => {
    await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1',
      expectedCanonicalSessionId: null,
      expectedProfileVersion: 1,
    });
    h.sqlite!.prepare(`UPDATE bot_profiles
      SET attention_reason = 'provider_quota_limit', attention_at = 42
      WHERE id = 'bot-1'`).run();

    const [profile] = await invoke('local-db:bots:list', undefined);
    expect(profile).toMatchObject({
      id: 'bot-1',
      failureReason: 'provider_quota_limit',
      needsAttention: true,
    });
  });

  it.each([
    { providerId: 'hermes', saved: '', efforts: [], modelDefault: null, expected: '' },
    { providerId: 'hermes', saved: '', efforts: ['low', 'medium'], modelDefault: 'medium', expected: 'medium' },
    { providerId: 'hermes', saved: 'low', efforts: ['low', 'medium'], modelDefault: 'medium', expected: 'low' },
    { providerId: null, saved: '', efforts: ['medium', 'high'], modelDefault: 'medium', expected: 'medium' },
  ])('opens the first custom Pi group task with provider "$providerId", saved effort "$saved" and model default $modelDefault', async ({
    providerId, saved, efforts, modelDefault, expected,
  }) => {
    const botId = 'custom-pi';
    const model = 'hermes-agent';
    await invoke('local-db:bots:create', {
      id: botId, name: 'Hermes', capabilities: { harness: 'pi', model, providerId, effort: saved },
    });
    const readDefault = vi.fn(() => ({ agentKind: 'pi' as const, model, providerId: 'hermes', effort: 'xhigh' as const, fastMode: false }));
    const resolve = createSessionExecutionResolver({
      captureOwner: () => () => {},
      readCaller: vi.fn(),
      readDefault,
      availableAgents: () => ['pi'],
      availableModels: () => [{ id: model, efforts, defaultEffort: modelDefault }],
      readProviderRouting: async () => ({
        availability: { pi: [{ id: 'hermes', name: 'Hermes', models: [model] }], codex: [], 'claude-code': [] },
        resolveDefaultProviderIdForModel: () => 'hermes',
      }),
      hasCindyAiApiKey: () => false,
    });
    setSessionOpeningModelAdmission(async (body, sourceSessionId) => {
      const selected = await resolve(body, sourceSessionId);
      return { ...body, providerId: selected.providerId, effort: selected.effort ?? '' };
    });
    h.sqlite!.exec('CREATE TABLE bot_group_members(group_id TEXT, bot_id TEXT)');
    h.sqlite!.prepare('INSERT INTO bot_group_members VALUES (?, ?)').run('room', botId);
    const lane = await ensureBotGroupLaneSession({
      botId, groupId: 'room', title: 'Group', chatAccess: { mode: 'owner', revision: 1 },
    });
    if (!lane.ok) throw new Error(lane.message);
    expect(lane.created).toBe(true);
    expect(h.sqlite!.prepare('SELECT model, provider_id, effort FROM sessions WHERE id = ?').get(lane.sessionId))
      .toEqual({ model, provider_id: 'hermes', effort: expected });
    expect(readDefault).not.toHaveBeenCalled();
  });

  it.each(['profile', 'group'] as const)('rejects unsupported %s effort before creating a topic session and reuses a corrected route', async scope => {
    const model = 'custom-topic';
    const providerId = 'topic-source';
    const botId = 'bot-1';
    const route = { model, providerId, effort: 'high' as const };
    const save = (effort: string) => h.sqlite!.prepare('UPDATE bot_profile_versions SET capabilities_json = ? WHERE bot_id = ?')
      .run(JSON.stringify({ ...route, harness: 'codex', effort }), botId);
    save(scope === 'profile' ? 'high' : '');
    h.sqlite!.exec("CREATE TABLE bot_group_members(group_id TEXT, bot_id TEXT); INSERT INTO bot_group_members VALUES ('room','bot-1')");
    const resolve = createSessionExecutionResolver({
      captureOwner: () => () => {}, readCaller: vi.fn(), readDefault: vi.fn(),
      availableAgents: () => ['codex'], availableModels: () => [{ id: model, efforts: ['high'], defaultEffort: 'high' }],
      readProviderRouting: async () => ({
        availability: { pi: [], 'claude-code': [], codex: [{ id: providerId, name: 'Custom', models: [model],
          effortMetaByModel: { [model]: { efforts: [], defaultEffort: null } } }] },
        resolveDefaultProviderIdForModel: () => null,
      }),
      hasCindyAiApiKey: () => false,
    });
    const admit = vi.fn(async (body: SessionOpenBody, source?: string | null) => {
      const selected = await resolve(body, source);
      return { ...body, agentKind: 'codex' as const, providerId: selected.providerId, effort: selected.effort ?? '' };
    });
    setSessionOpeningModelAdmission(admit);
    const lane = { botId, groupId: 'room', threadRootId: 'root', title: 'Topic', chatAccess: { mode: 'owner' as const, revision: 1 } };
    const modelRoute = scope === 'group' ? { ...route, agentKind: 'codex' as const } : undefined;
    const rows = () => h.sqlite!.prepare('SELECT id, model, provider_id, effort FROM sessions WHERE model = ?').all(model);
    await expect(ensureBotGroupLaneSession({ ...lane, modelRoute })).resolves.toEqual({
      ok: false, errorCode: 'EFFORT_UNSUPPORTED', message: 'RUNTIME_ERROR',
    });
    expect(admit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(route), null);
    expect(rows()).toEqual([]);
    if (scope === 'profile') save('');
    const corrected = { ...lane, modelRoute: modelRoute && { ...modelRoute, effort: undefined } };
    const retry = await ensureBotGroupLaneSession(corrected);
    if (!retry.ok) throw new Error(retry.message);
    expect(retry.created).toBe(true);
    await expect(ensureBotGroupLaneSession(corrected)).resolves.toMatchObject({ created: false, sessionId: retry.sessionId });
    expect(admit).toHaveBeenCalledTimes(2);
    expect(rows()).toEqual([{ id: retry.sessionId, model, provider_id: providerId, effort: '' }]);
  });

  it('continues a group task in its project, rebinds a missing project and isolates a chat grant', async () => {
    h.sqlite!.exec("CREATE TABLE bot_group_members(group_id TEXT, bot_id TEXT); INSERT INTO bot_group_members VALUES ('room','bot-1')");
    const lane = { botId: 'bot-1', groupId: 'room', title: 'Group', chatAccess: { mode: 'owner' as const, revision: 1 } };
    const read = (id: string) => h.sqlite!.prepare('SELECT project_dir, working_dir, workspace_kind, status FROM sessions WHERE id = ?').get(id);
    const first = await ensureBotGroupLaneSession({ ...lane, projectDir: '/development' });
    if (!first.ok) throw new Error(first.message);
    const followup = await ensureBotGroupLaneSession({ ...lane, projectDir: '/buddy', continueConversation: true }, async dir => dir);
    expect(followup).toMatchObject({ sessionId: first.sessionId, created: false });
    const next = await ensureBotGroupLaneSession({ ...lane, continueConversation: true }, async () => null);
    if (!next.ok) throw new Error(next.message);
    expect(read(first.sessionId)).toMatchObject({ status: 'archived' });
    expect(read(next.sessionId)).toMatchObject({ workspace_kind: 'dialogue', project_dir: null });
    const chat = await ensureBotGroupLaneSession({ ...lane, chatAccess: { mode: 'chat', revision: 2 }, projectDir: '/development' });
    if (!chat.ok) throw new Error(chat.message);
    expect(read(chat.sessionId)).toMatchObject({ workspace_kind: 'dialogue', project_dir: '/development',
      working_dir: expect.stringContaining('chat-workspaces') });
  });

  it('switches a group lane for per-group model override, resets on follow-buddy null, and clamps :policy:ro to ask', async () => {
    h.sqlite!.exec("CREATE TABLE bot_group_members(group_id TEXT, bot_id TEXT); INSERT INTO bot_group_members VALUES ('room','bot-1')");
    h.sqlite!.prepare("UPDATE bot_profile_versions SET capabilities_json = ? WHERE bot_id = 'bot-1'")
      .run(JSON.stringify({ permissions: 'trusted', harness: 'codex', model: 'gpt-5-primary' }));
    const read = (id: string) => h.sqlite!.prepare('SELECT model, agent_kind, permission_mode, status FROM sessions WHERE id = ?').get(id);

    const base = await ensureBotGroupLaneSession({
      botId: 'bot-1', groupId: 'room', title: 'Group', chatAccess: { mode: 'owner', revision: 1 }, modelRoute: null,
    });
    if (!base.ok) throw new Error(base.message);
    const baseRow = read(base.sessionId) as { model: string; agent_kind: string };

    const overridden = await ensureBotGroupLaneSession({
      botId: 'bot-1', groupId: 'room', title: 'Group', chatAccess: { mode: 'owner', revision: 1 },
      modelRoute: { agentKind: 'claude-code', model: 'claude-opus-4-6', providerId: null, effort: 'high' },
    });
    if (!overridden.ok) throw new Error(overridden.message);
    expect(overridden.sessionId).not.toBe(base.sessionId);
    expect(read(base.sessionId)).toMatchObject({ status: 'archived' });
    expect(read(overridden.sessionId)).toMatchObject({ model: 'claude-opus-4-6', agent_kind: 'cc', status: 'active' });

    const reset = await ensureBotGroupLaneSession({
      botId: 'bot-1', groupId: 'room', title: 'Group', chatAccess: { mode: 'owner', revision: 1 }, modelRoute: null,
    });
    if (!reset.ok) throw new Error(reset.message);
    expect(reset.sessionId).not.toBe(overridden.sessionId);
    expect(read(overridden.sessionId)).toMatchObject({ status: 'archived' });
    expect(read(reset.sessionId)).toMatchObject({ model: baseRow.model, agent_kind: baseRow.agent_kind, status: 'active' });

    const roLane = await ensureBotGroupLaneSession({
      botId: 'bot-1', groupId: 'room', title: 'Group RO',
      chatAccess: { mode: 'tools', revision: 2, guestPolicy: 'ro' },
      projectDir: '/development',
    });
    if (!roLane.ok) throw new Error(roLane.message);
    expect(read(roLane.sessionId)).toMatchObject({ permission_mode: 'ask', status: 'active' });
  });

  it('resolves modelGroup overrides dynamically and resets agentDeviceId and fastMode when returning to follow-buddy', async () => {
    h.sqlite!.exec("CREATE TABLE bot_group_members(group_id TEXT, bot_id TEXT); INSERT INTO bot_group_members VALUES ('room','bot-1')");
    h.sqlite!.prepare("UPDATE bot_profile_versions SET capabilities_json = ? WHERE bot_id = 'bot-1'")
      .run(JSON.stringify({ permissions: 'trusted', harness: 'codex', model: 'gpt-5-primary', providerId: 'openai' }));
    const readFull = (id: string) => h.sqlite!
      .prepare('SELECT model, agent_kind, provider_id, agent_device_id, fast_mode, status FROM sessions WHERE id = ?')
      .get(id);
    const resolved: BotModelRoute = {
      harness: 'codex',
      model: 'gpt-5-primary',
      providerId: 'openai',
      effort: 'high',
      fastMode: true,
      agentDeviceId: 'share:studio',
    };
    const preview = vi.fn(async (): Promise<BotModelRoute | null> => resolved);
    modelSettings.setBotModelGroupPreview(preview);
    try {
      const overridden = await ensureBotGroupLaneSession({
        botId: 'bot-1',
        groupId: 'room',
        title: 'Group',
        chatAccess: { mode: 'owner', revision: 1 },
        modelRoute: { agentKind: 'claude-code', model: 'placeholder', providerId: null, modelGroup: 'smart-auto' },
      });
      if (!overridden.ok) throw new Error(overridden.message);
      expect(preview).toHaveBeenCalledWith('smart-auto', undefined);
      expect(readFull(overridden.sessionId)).toMatchObject({
        model: 'gpt-5-primary',
        agent_kind: 'codex',
        provider_id: 'openai',
        agent_device_id: 'share:studio',
        fast_mode: 1,
        status: 'active',
      });

      const reset = await ensureBotGroupLaneSession({
        botId: 'bot-1',
        groupId: 'room',
        title: 'Group',
        chatAccess: { mode: 'owner', revision: 1 },
        modelRoute: null,
      });
      if (!reset.ok) throw new Error(reset.message);
      expect(reset.sessionId).not.toBe(overridden.sessionId);
      expect(readFull(overridden.sessionId)).toMatchObject({ status: 'archived' });
      expect(readFull(reset.sessionId)).toMatchObject({
        model: 'gpt-5-primary',
        agent_kind: 'codex',
        agent_device_id: null,
        fast_mode: 0,
        status: 'active',
      });
    } finally {
      modelSettings.setBotModelGroupPreview(null);
    }
  });

  it('reuses a group lane when the bot profile follows an ultrafast route', async () => {
    h.sqlite!.exec("CREATE TABLE bot_group_members(group_id TEXT, bot_id TEXT); INSERT INTO bot_group_members VALUES ('room','bot-1')");
    h.sqlite!.prepare("UPDATE bot_profile_versions SET capabilities_json = ? WHERE bot_id = 'bot-1'")
      .run(JSON.stringify({ permissions: 'trusted', harness: 'codex', model: 'gpt-5-primary', providerId: 'openai', fastMode: 'ultrafast' }));
    const ensure = () => ensureBotGroupLaneSession({
      botId: 'bot-1', groupId: 'room', title: 'Group', chatAccess: { mode: 'owner', revision: 1 }, modelRoute: null,
    });
    const first = await ensure();
    if (!first.ok) throw new Error(first.message);
    expect(first.created).toBe(true);
    expect(h.sqlite!.prepare('SELECT fast_mode FROM sessions WHERE id = ?').get(first.sessionId)).toEqual({ fast_mode: 2 });
    await expect(ensure()).resolves.toMatchObject({ ok: true, sessionId: first.sessionId, created: false });
    expect(h.sqlite!.prepare('SELECT status FROM sessions WHERE id = ?').get(first.sessionId)).toEqual({ status: 'active' });
  });

  it('picks a read-only guest lane model group route on this computer and moves a lane stranded elsewhere back', async () => {
    h.sqlite!.exec("CREATE TABLE bot_group_members(group_id TEXT, bot_id TEXT); INSERT INTO bot_group_members VALUES ('room','bot-1')");
    h.sqlite!.prepare("UPDATE bot_profile_versions SET capabilities_json = ? WHERE bot_id = 'bot-1'").run(JSON.stringify({
      harness: 'codex', model: 'gpt', providerId: 'openai',
      modelChain: [{ harness: 'codex', model: 'gpt', providerId: 'openai', effort: '', fastMode: false, modelGroup: 'src:openai', agentDeviceId: 'other-mac' }],
    }));
    const remote: BotModelRoute = { harness: 'codex', model: 'gpt', providerId: 'openai', effort: '', fastMode: false, agentDeviceId: 'other-mac' };
    const local: BotModelRoute = { harness: 'codex', model: 'gpt', providerId: 'openai', effort: '', fastMode: false };
    const preview = vi.fn(async (_groupId: string, pick?: { localOnly?: boolean }): Promise<BotModelRoute | null> => (pick?.localOnly ? local : remote));
    const device = (id: string) => (h.sqlite!.prepare('SELECT agent_device_id FROM sessions WHERE id = ?').get(id) as { agent_device_id: string | null }).agent_device_id;
    const roAccess = { mode: 'tools' as const, revision: 2, guestPolicy: 'ro' as const };
    modelSettings.setBotModelGroupPreview(preview);
    try {
      const owner = await ensureBotGroupLaneSession({ botId: 'bot-1', groupId: 'room', title: 'Group', chatAccess: { mode: 'owner', revision: 1 } });
      if (!owner.ok) throw new Error(owner.message);
      expect(device(owner.sessionId)).toBe('other-mac');

      const guest = await ensureBotGroupLaneSession({ botId: 'bot-1', groupId: 'room', title: 'Group RO', chatAccess: roAccess, projectDir: '/development' });
      if (!guest.ok) throw new Error(guest.message);
      expect(device(guest.sessionId)).toBeNull();
      expect(preview).toHaveBeenLastCalledWith('src:openai', { localOnly: true });

      h.sqlite!.prepare("UPDATE sessions SET agent_device_id = 'other-mac' WHERE id = ?").run(guest.sessionId);
      preview.mockResolvedValueOnce(null);
      await expect(ensureBotGroupLaneSession({ botId: 'bot-1', groupId: 'room', title: 'Group RO', chatAccess: roAccess, projectDir: '/development' }))
        .resolves.toMatchObject({ ok: false, errorCode: 'READ_ONLY_ENGINE_UNSUPPORTED' });
      expect(h.sqlite!.prepare('SELECT status, agent_device_id FROM sessions WHERE id = ?').get(guest.sessionId))
        .toMatchObject({ status: 'active', agent_device_id: 'other-mac' });

      const moved = await ensureBotGroupLaneSession({ botId: 'bot-1', groupId: 'room', title: 'Group RO', chatAccess: roAccess, projectDir: '/development' });
      if (!moved.ok) throw new Error(moved.message);
      expect(moved.sessionId).not.toBe(guest.sessionId);
      expect(device(moved.sessionId)).toBeNull();

      const settled = await ensureBotGroupLaneSession({ botId: 'bot-1', groupId: 'room', title: 'Group RO', chatAccess: roAccess, projectDir: '/development' });
      expect(settled).toMatchObject({ ok: true, sessionId: moved.sessionId, created: false });
    } finally {
      modelSettings.setBotModelGroupPreview(null);
    }
  });

  it('starts a source-routed group lane on the saved effort without replacing an existing lane', async () => {
    h.sqlite!.exec("CREATE TABLE bot_group_members(group_id TEXT, bot_id TEXT); INSERT INTO bot_group_members VALUES ('room','bot-1')");
    h.sqlite!.prepare("UPDATE bot_profile_versions SET capabilities_json = ? WHERE bot_id = 'bot-1'").run(JSON.stringify({
      harness: 'codex', model: 'gpt', providerId: 'openai',
      modelChain: [{ harness: 'codex', model: 'gpt', providerId: 'openai', effort: 'max', fastMode: false, modelGroup: 'src:openai' }],
    }));
    modelSettings.setBotModelGroupPreview(async (_groupId, pick) => (
      { harness: 'codex', model: 'gpt', providerId: 'openai', effort: pick?.savedEffort ?? '', fastMode: false }));
    const effort = (id: string) => (h.sqlite!.prepare('SELECT effort FROM sessions WHERE id = ?').get(id) as { effort: string | null }).effort;
    const ensure = () => ensureBotGroupLaneSession({
      botId: 'bot-1', groupId: 'room', title: 'Group', chatAccess: { mode: 'owner', revision: 1 }, modelRoute: null });
    try {
      const lane = await ensure();
      if (!lane.ok) throw new Error(lane.message);
      expect(effort(lane.sessionId)).toBe('max');
      h.sqlite!.prepare("UPDATE sessions SET effort = 'low' WHERE id = ?").run(lane.sessionId);
      expect(await ensure()).toMatchObject({ ok: true, sessionId: lane.sessionId, created: false });
      expect(effort(lane.sessionId)).toBe('low');
      h.sqlite!.prepare("UPDATE sessions SET model = 'old-model' WHERE id = ?").run(lane.sessionId);
      const moved = await ensure();
      if (!moved.ok) throw new Error(moved.message);
      expect(moved.sessionId).not.toBe(lane.sessionId);
      expect(effort(moved.sessionId)).toBe('max');
    } finally {
      modelSettings.setBotModelGroupPreview(null);
    }
  });

  it.each([
    { name: 'the chosen effort is used', supported: true, first: 'max', changed: 'low', second: 'low' },
    { name: 'the source does not offer the chosen effort', supported: false, first: 'high', changed: 'low', second: 'high' },
  ])('keeps one group lane across messages when $name on a source route', async ({ supported, first, changed, second }) => {
    h.sqlite!.exec("CREATE TABLE bot_group_members(group_id TEXT, bot_id TEXT); INSERT INTO bot_group_members VALUES ('room','bot-1')");
    modelSettings.setBotModelGroupPreview(async (_groupId, pick) => (
      { harness: 'codex', model: 'gpt', providerId: 'openai', effort: supported ? pick?.savedEffort ?? '' : '', fastMode: false }));
    const effort = (id: string) => (h.sqlite!.prepare('SELECT effort FROM sessions WHERE id = ?').get(id) as { effort: string | null }).effort;
    const ensure = (chosen: string) => ensureBotGroupLaneSession({
      botId: 'bot-1', groupId: 'room', title: 'Group', chatAccess: { mode: 'owner', revision: 1 },
      modelRoute: { agentKind: 'codex', model: 'gpt', providerId: 'openai', effort: chosen, modelGroup: 'src:openai' },
    });
    try {
      const lane = await ensure('max');
      if (!lane.ok) throw new Error(lane.message);
      expect(effort(lane.sessionId)).toBe(first);
      expect(await ensure('max')).toMatchObject({ ok: true, sessionId: lane.sessionId, created: false });
      expect(await ensure('max')).toMatchObject({ ok: true, sessionId: lane.sessionId, created: false });
      const next = await ensure(changed);
      if (!next.ok) throw new Error(next.message);
      expect(next.created).toBe(supported);
      expect(effort(next.sessionId)).toBe(second);
    } finally {
      modelSettings.setBotModelGroupPreview(null);
    }
  });

  it('refuses a read-only guest lane on an engine that cannot open the project read-only, before creating a session', async () => {
    h.sqlite!.exec("CREATE TABLE bot_group_members(group_id TEXT, bot_id TEXT); INSERT INTO bot_group_members VALUES ('room','bot-1')");
    h.sqlite!.prepare("UPDATE bot_profile_versions SET capabilities_json = ? WHERE bot_id = 'bot-1'")
      .run(JSON.stringify({ harness: 'codex', model: 'gpt-5-primary' }));
    const sessionCount = () => (h.sqlite!.prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n;
    const roAccess = { mode: 'tools' as const, revision: 2, guestPolicy: 'ro' as const };
    const acpRoute = { agentKind: 'acp' as const, model: 'default', providerId: 'acp-plugin:gemini:gemini' };
    const before = sessionCount();

    await expect(ensureBotGroupLaneSession({
      botId: 'bot-1', groupId: 'room', title: 'Group RO', chatAccess: roAccess, projectDir: '/development', modelRoute: acpRoute,
    })).resolves.toMatchObject({ ok: false, errorCode: 'READ_ONLY_ENGINE_UNSUPPORTED' });
    await expect(ensureBotGroupLaneSession({
      botId: 'bot-1', groupId: 'room', title: 'Group RO', chatAccess: roAccess, projectDir: '/development',
      modelRoute: { agentKind: 'codex', model: 'gpt-5-primary', providerId: null, agentDeviceId: 'device-2' },
    })).resolves.toMatchObject({ ok: false, errorCode: 'READ_ONLY_ENGINE_UNSUPPORTED' });
    expect(sessionCount()).toBe(before);

    const ownerLane = await ensureBotGroupLaneSession({
      botId: 'bot-1', groupId: 'room', title: 'Group', chatAccess: { mode: 'owner', revision: 1 }, modelRoute: acpRoute,
    });
    expect(ownerLane.ok).toBe(true);
  });

  it.each([['acp', null], ['codex', 'device-2']])('reuses a read-only guest lane with stale %s route fields after the default returns to a local engine', async (agentKind, agentDeviceId) => {
    h.sqlite!.exec("CREATE TABLE bot_group_members(group_id TEXT, bot_id TEXT); INSERT INTO bot_group_members VALUES ('room','bot-1')");
    h.sqlite!.prepare("UPDATE bot_profile_versions SET capabilities_json = ? WHERE bot_id = 'bot-1'")
      .run(JSON.stringify({ harness: 'codex', model: 'gpt-5-primary' }));
    const input = {
      botId: 'bot-1', groupId: 'room', title: 'Group RO', projectDir: '/development',
      chatAccess: { mode: 'tools' as const, revision: 2, guestPolicy: 'ro' as const },
    };
    const roLane = await ensureBotGroupLaneSession(input);
    if (!roLane.ok) throw new Error(roLane.message);
    h.sqlite!.prepare('UPDATE sessions SET agent_kind = ?, agent_device_id = ? WHERE id = ?')
      .run(agentKind, agentDeviceId, roLane.sessionId);
    await expect(ensureBotGroupLaneSession(input)).resolves.toMatchObject({
      ok: true, created: false, sessionId: roLane.sessionId, permissionSynced: true,
    });
    await expect(ensureBotGroupLaneSession({
      ...input, modelRoute: { agentKind: 'acp', model: 'default', providerId: 'acp-plugin:gemini:gemini' },
    })).resolves.toMatchObject({ ok: false, errorCode: 'READ_ONLY_ENGINE_UNSUPPORTED' });
  });

  it.each([
    ['acp', { harness: 'acp', model: 'default', providerId: 'acp-plugin:gemini:gemini' }],
    ['remote', { harness: 'codex', model: 'gpt-5-primary', providerId: 'openai', agentDeviceId: 'device-2' }],
  ])('refuses an existing local read-only guest lane when the buddy default switches to %s without a per-group override', async (_label, nextCapabilities) => {
    h.sqlite!.exec("CREATE TABLE bot_group_members(group_id TEXT, bot_id TEXT); INSERT INTO bot_group_members VALUES ('room','bot-1')");
    h.sqlite!.prepare("UPDATE bot_profile_versions SET capabilities_json = ? WHERE bot_id = 'bot-1'")
      .run(JSON.stringify({ harness: 'pi', model: 'glm-5', providerId: 'xd' }));
    const input = {
      botId: 'bot-1', groupId: 'room', title: 'Group RO', projectDir: '/development',
      chatAccess: { mode: 'tools' as const, revision: 2, guestPolicy: 'ro' as const },
    };
    const roLane = await ensureBotGroupLaneSession(input);
    if (!roLane.ok) throw new Error(roLane.message);
    expect(roLane.created).toBe(true);

    h.sqlite!.prepare("UPDATE bot_profile_versions SET capabilities_json = ? WHERE bot_id = 'bot-1'")
      .run(JSON.stringify(nextCapabilities));

    await expect(ensureBotGroupLaneSession(input)).resolves.toMatchObject({
      ok: false, errorCode: 'READ_ONLY_ENGINE_UNSUPPORTED',
    });
    expect(h.sqlite!.prepare('SELECT status, agent_kind, agent_device_id FROM sessions WHERE id = ?').get(roLane.sessionId))
      .toMatchObject({ status: 'active', agent_kind: 'pi', agent_device_id: null });

    await expect(ensureBotGroupLaneSession({ ...input, modelRoute: null })).resolves.toMatchObject({
      ok: false, errorCode: 'READ_ONLY_ENGINE_UNSUPPORTED',
    });
    await expect(ensureBotGroupLaneSession({
      ...input, modelRoute: { agentKind: 'pi', model: 'glm-5', providerId: 'xd' },
    })).resolves.toMatchObject({ ok: true, created: false, sessionId: roLane.sessionId, permissionSynced: true });
  });

  it('resolves Bot history ids in main and never accepts a renderer-owned search scope', async () => {
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1',
      expectedCanonicalSessionId: null,
      expectedProfileVersion: 1,
    });
    h.sqlite!.exec("CREATE TABLE bot_group_members(group_id TEXT, bot_id TEXT); INSERT INTO bot_group_members VALUES ('room','bot-1')");
    vi.mocked(emitSessionCreated).mockClear();
    const group = await ensureBotGroupLaneSession({ botId: 'bot-1', groupId: 'room', title: 'Group' });
    const thread = await ensureBotGroupLaneSession({ botId: 'bot-1', groupId: 'room', title: 'Topic',
      chatAccess: { mode: 'owner', revision: 1 }, threadRootId: 'root' });
    const digest = await ensureBotGroupLaneSession({ botId: 'bot-1', groupId: 'room', title: 'Private digest',
      chatAccess: { mode: 'owner', revision: 1 }, personalDigest: true });
    if (!group.ok || !thread.ok || !digest.ok) throw new Error('Fixture lane creation failed');
    expect(emitSessionCreated).toHaveBeenCalledTimes(3);
    expect(emitSessionCreated).toHaveBeenCalledWith(digest.sessionId);
    expect(emitSessionCreated).toHaveBeenCalledWith(group.sessionId);
    expect(emitSessionCreated).toHaveBeenCalledWith(thread.sessionId);
    h.sqlite!.prepare("UPDATE sessions SET status='archived' WHERE id=?").run(group.sessionId);
    h.searchConversations.mockResolvedValue({
      query: 'release',
      results: [],
      vectorUsed: false,
      vectorSkipReason: null,
      poolCapped: false,
    });

    await invoke('local-db:bots:search-history', {
      botId: 'bot-1',
      query: 'release',
      limit: 12,
      sessionIds: ['foreign-session'],
    });

    expect(h.searchConversations).toHaveBeenCalledWith(
      expect.objectContaining({
        query: 'release',
        limit: 12,
        filters: expect.objectContaining({ sessionIds: expect.arrayContaining([created.session.id, group.sessionId, thread.sessionId, digest.sessionId]) }),
      }),
      { sessionSources: null, readClient: expect.any(Function) },
    );
    expect(h.searchConversations.mock.lastCall?.[1].readClient().drizzle).toBe(h.db);
    expect(h.searchConversations.mock.lastCall?.[0].filters.sessionIds).toHaveLength(4);
  });

  it('routes only the delegated iMessage group to its new teammate session', async () => {
    vi.doMock('../../../maker-ipc/register', () => ({}));
    const { createImCompanionRouteDeps } = await import('../../../im/shared/imBotBindingRuntime')
      .finally(() => vi.doUnmock('../../../maker-ipc/register'));
    await invoke('local-db:bots:create', { id: 'bot-2', name: 'Group recipient' });
    const selected = 'any;+;selected', other = 'any;+;control';
    const authorization = 'ab'.repeat(32);
    const connectionId = 'abcd12345678';
    const contextId = `imessage-${connectionId}`;
    const im = new BlueBubblesIM({} as never, { contextId: () => contextId } as never);
    vi.spyOn(im, 'groupAuthorization').mockReturnValue(authorization);
    const read = vi.spyOn(botImConnectionStore, 'readBotImConnection').mockReturnValue({
      id: connectionId, botId: 'bot-1', channel: 'imessage', createdAt: 1, botContextId: contextId,
      iMessageGroupRoutes: { [selected]: { botId: 'bot-2', authorization, revision: 'abcdef123456', replyMode: 'always' } },
    });
    const unbind = bindImRuntimeFixture({
      companionRoutes: createImCompanionRouteDeps,
      sessionControl: { registerSwitchedSessionVendorOptionsResolver: () => () => {} },
    });
    let router: ReturnType<typeof wireIMessageOrchestrator> | undefined;
    try {
      router = wireIMessageOrchestrator(im, {} as never, { instanceKey: connectionId, companionBotId: 'bot-1', connectionId });
      for (const [group, botId] of [[selected, 'bot-2'], [other, 'bot-1']]) {
        const target = await router.turnRunner.resolveRouteTarget(contextId, group);
        expect(target?.botOwned).toEqual({ botId, lane: 'channel' });
        const saved = h.sqlite!.prepare('SELECT bot_id,route_key FROM bot_session_links WHERE session_id=?').get(target!.row.id);
        expect(saved).toMatchObject({ bot_id: botId, route_key: `im:imessage:${contextId}:g:${group}` });
      }
    } finally { router?.unregister(); unbind(); read.mockRestore(); await im.dispose(); }
  });

  it('creates one IM channel lane per route key, notifies the task list and keeps it out of private history search', async () => {
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1',
      expectedCanonicalSessionId: null,
      expectedProfileVersion: 1,
    });
    vi.mocked(emitSessionCreated).mockClear();
    const routeKey = 'im:telegram:777:g:-100123';
    const first = await ensureBotChannelLaneSession({ botId: 'bot-1', routeKey, title: '[TG·群] 100123' });
    expect(first).toMatchObject({ ok: true, created: true });
    if (!first.ok) throw new Error(first.message);
    await expect(ensureBotChannelLaneSession({ botId: 'bot-1', routeKey, title: 'ignored' }))
      .resolves.toEqual({ ok: true, sessionId: first.sessionId, created: false });
    h.sqlite!.exec(`CREATE TABLE IF NOT EXISTS task_tags(id TEXT PRIMARY KEY,name TEXT,color TEXT,favorite_order INTEGER,sort_order INTEGER,revision INTEGER,name_customized INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS session_task_tags(session_id TEXT,tag_id TEXT);
      CREATE TABLE IF NOT EXISTS plugin_task_requests(id TEXT PRIMARY KEY, plugin_id TEXT, operation TEXT, payload TEXT);`);
    h.sqlite!.prepare("UPDATE sessions SET status = 'archived' WHERE id = ?").run(first.sessionId);
    const second = await ensureBotChannelLaneSession({ botId: 'bot-1', routeKey, title: '[TG·群] 100123' });
    expect(second).toMatchObject({ ok: true, created: true });
    if (!second.ok) throw new Error(second.message);
    expect(second.sessionId).not.toBe(first.sessionId);
    expect(h.sqlite!.prepare('SELECT status FROM sessions WHERE id = ?').get(first.sessionId)).toEqual({ status: 'archived' });
    expect(h.sqlite!.prepare('SELECT archived_at AS archivedAt FROM bot_session_links WHERE session_id = ?').get(first.sessionId))
      .toEqual({ archivedAt: expect.any(Number) });
    expect(emitSessionCreated).toHaveBeenCalledTimes(2);
    expect(emitSessionCreated).toHaveBeenNthCalledWith(1, first.sessionId);
    expect(emitSessionCreated).toHaveBeenNthCalledWith(2, second.sessionId);
    await expect(findBotChannelLaneSession('bot-1', routeKey)).resolves.toBe(second.sessionId);
    const canonical = h.sqlite!.prepare(
      'SELECT working_dir AS workingDir, model, permission_mode AS permissionMode FROM sessions WHERE id = ?',
    ).get(created.session.id);
    expect(h.sqlite!.prepare(
      `SELECT s.source, s.status, s.title, s.workspace_kind AS workspaceKind, s.working_dir AS workingDir,
              s.model, s.permission_mode AS permissionMode, l.role, l.route_key AS routeKey
       FROM sessions s JOIN bot_session_links l ON l.session_id = s.id WHERE s.id = ?`,
    ).get(second.sessionId)).toEqual({
      source: 'bot',
      status: 'active',
      title: '[TG·群] 100123',
      workspaceKind: 'dialogue',
      role: 'channel',
      routeKey,
      ...canonical as object,
    });

    const [profile] = await invoke('local-db:bots:list', undefined);
    expect(profile.sessions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: first.sessionId, kind: 'channel', role: 'channel' }),
    ]));

    h.searchConversations.mockResolvedValue({
      query: 'release', results: [], vectorUsed: false, vectorSkipReason: null, poolCapped: false,
    });
    await invoke('local-db:bots:search-history', { botId: 'bot-1', query: 'release', limit: 5 });
    expect(h.searchConversations).toHaveBeenLastCalledWith(
      expect.objectContaining({ filters: expect.objectContaining({ sessionIds: [created.session.id] }) }),
      { sessionSources: null, readClient: expect.any(Function) },
    );

    await expect(archiveBotChannelLanes({ routeKeyPrefix: 'im:telegram:777:' }))
      .resolves.toEqual([second.sessionId]);
    await expect(findBotChannelLaneSession('bot-1', routeKey)).resolves.toBeNull();
    const fresh = await ensureBotChannelLaneSession({ botId: 'bot-1', routeKey, title: '[TG·群] 100123' });
    expect(fresh).toMatchObject({ ok: true, created: true });
    expect(fresh.ok && fresh.sessionId).not.toBe(first.sessionId);
  });

  it.each(['local', 'remote'])('opens one private-chat topic per main-chat message via %s, with its own context note and timeline entry', async (entry) => {
    const topicInvoke = async (channel: string, body: unknown): Promise<any> => entry === 'local' ? invoke(channel, body)
      : runDeviceLinkInvokeContext({ controllerDeviceId: 'mobile-1', channel }, () => h.handlers.get(channel)!({}, body));
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 1,
    });
    const chatId = created.session.id;
    const insert = h.sqlite!.prepare('INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)');
    insert.run('m-root', 'bot-opening:inv-1', chatId, 'user', JSON.stringify({ text: 'Plan the launch post' }), 1_000);
    const root = { botId: 'bot-1', rootSessionId: chatId, rootClientId: 'bot-opening:inv-1' };

    vi.mocked(emitSessionCreated).mockClear();
    await expect(topicInvoke('local-db:bots:dm-thread:ensure', { ...root, rootClientId: 'missing' }))
      .resolves.toMatchObject({ ok: false, errorCode: 'ROOT_UNAVAILABLE' });
    const first = await topicInvoke('local-db:bots:dm-thread:ensure', { ...root, title: 'Plan the launch post' });
    expect(first).toMatchObject({ ok: true, created: true });
    expect(emitSessionCreated).toHaveBeenCalledWith(first.sessionId);
    expect(h.sqlite!.prepare('SELECT title FROM sessions WHERE id = ?').get(first.sessionId))
      .toEqual({ title: 'Plan the launch post' });
    await expect(topicInvoke('local-db:bots:dm-thread:ensure', root))
      .resolves.toEqual({ ok: true, sessionId: first.sessionId, created: false });
    const canonical = h.sqlite!.prepare('SELECT working_dir AS workingDir, permission_mode AS permissionMode FROM sessions WHERE id = ?')
      .get(chatId);
    expect(h.sqlite!.prepare(`SELECT s.source, s.working_dir AS workingDir, s.permission_mode AS permissionMode,
        l.role, l.route_key AS routeKey FROM sessions s JOIN bot_session_links l ON l.session_id = s.id WHERE s.id = ?`)
      .get(first.sessionId)).toEqual({ source: 'bot', role: 'thread', routeKey: `dm-thread:${chatId}:bot-opening:inv-1`, ...canonical as object });
    const [profile] = await invoke('local-db:bots:list', undefined);
    expect(profile.sessions).toEqual(expect.arrayContaining([expect.objectContaining({
      id: first.sessionId, kind: 'thread', threadRoot: { rootSessionId: chatId, rootClientId: 'bot-opening:inv-1' },
    })]));

    const remoteProfile = await runDeviceLinkInvokeContext({ controllerDeviceId: 'mobile-1', channel: 'local-db:bots:get' },
      () => h.handlers.get('local-db:bots:get')!({}, 'bot-1'));
    expect(remoteProfile).toMatchObject({ dmThreadsSupported: true, sessions: expect.arrayContaining([
      { id: first.sessionId, role: 'thread', status: 'active', threadRoot: { rootSessionId: chatId, rootClientId: 'bot-opening:inv-1' },
        unreadCount: 0, lastMessagePreview: null, lastMessageAt: null },
    ]) });

    await expect(topicInvoke('local-db:bots:dm-thread:list', { botId: 'bot-1', rootSessionId: chatId })).resolves.toEqual([]);
    insert.run('t-1', 'topic-1', first.sessionId, 'user', JSON.stringify({ text: 'Shorter, please' }), 2_000);
    insert.run('t-2', 'topic-2', first.sessionId, 'assistant', JSON.stringify('Here is a shorter draft.'), 3_000);
    await expect(topicInvoke('local-db:bots:dm-thread:list', { botId: 'bot-1', rootSessionId: chatId })).resolves.toEqual([{
      sessionId: first.sessionId, rootSessionId: chatId, rootClientId: 'bot-opening:inv-1',
      replyCount: 2, lastReplyAt: 3_000, lastAssistantAt: 3_000, createdAt: expect.any(Number),
    }]);

    const { readBotDmThreadContextNote } = await import('../../../maker-ipc/botDmThreadContext');
    expect((await readBotDmThreadContextNote(first.sessionId))?.text).toContain('Plan the launch post');
    await expect(readBotDmThreadContextNote(chatId)).resolves.toBeNull();
    const rootImage = `xdt-image://${chatId}/plan.png`;
    h.sqlite!.prepare("UPDATE messages SET content = ? WHERE id = 'm-root'")
      .run(JSON.stringify({ images: [{ url: rootImage, originalName: 'plan.png' }] }));
    expect(await readBotDmThreadContextNote(first.sessionId)).toMatchObject({
      sourceSessionId: chatId, imageUrls: [rootImage], text: expect.stringContaining('plan.png'),
    });
    h.sqlite!.prepare("UPDATE messages SET rewind_at = 5000 WHERE id = 'm-root'").run();
    const note = await readBotDmThreadContextNote(first.sessionId);
    expect(note?.text).toContain('不可用');
    expect(note?.imageUrls).toEqual([]);
    expect(note?.text).not.toContain('Plan the launch post');
  });

  it('rejects hidden failed assistant anchors and removes topics when their root becomes a failed reply', async () => {
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 1,
    });
    const chatId = created.session.id;
    const db = h.sqlite!;
    const failedMeta = JSON.stringify({ failedSamplingAttempt: { threadId: 'thread', turnId: 'turn', attempt: 1, itemId: 'failed' } });
    const insert = db.prepare('INSERT INTO messages (id, client_id, session_id, role, content, created_at, agent_meta) VALUES (?, ?, ?, ?, ?, ?, ?)');
    insert.run('failed-root', 'failed-root', chatId, 'assistant', JSON.stringify('Failed output'), 1_000, failedMeta);
    insert.run('visible-root', 'visible-root', chatId, 'assistant', JSON.stringify('Visible answer'), 2_000, null);
    const root = { botId: 'bot-1', rootSessionId: chatId };
    const ensure = (rootClientId: string) => invoke('local-db:bots:dm-thread:ensure', { ...root, rootClientId });
    const snapshot = () => ({ sessions: db.prepare('SELECT * FROM sessions ORDER BY id').all(),
      messages: db.prepare('SELECT * FROM messages ORDER BY id').all(), links: db.prepare('SELECT * FROM bot_session_links ORDER BY id').all() });
    const before = snapshot();
    await expect(ensure('failed-root')).resolves.toMatchObject({ ok: false, errorCode: 'ROOT_UNAVAILABLE' });
    expect(snapshot()).toEqual(before);
    insert.run('racing-root', 'racing-root', chatId, 'assistant', JSON.stringify('Output during topic creation'), 2_500, null);
    const beforeRace = snapshot();
    const write = h.tx!;
    h.tx = async (name, args, assertCommit) => {
      if (name === 'bots.createThreadLane') db.prepare('UPDATE messages SET agent_meta = ? WHERE id = ?').run(failedMeta, 'racing-root');
      return write(name, args, assertCommit);
    };
    try {
      await expect(ensure('racing-root')).resolves.toMatchObject({ ok: false, errorCode: 'ROOT_UNAVAILABLE' });
      expect(snapshot()).toEqual({ ...beforeRace, messages: beforeRace.messages.map(row =>
        (row as { id: string }).id === 'racing-root' ? { ...row as object, agent_meta: failedMeta } : row) });
    } finally { h.tx = write; }
    const topic = await ensure('visible-root');
    expect(topic).toMatchObject({ ok: true, created: true });
    insert.run('reply', 'reply', topic.sessionId, 'user', JSON.stringify({ text: 'First reply' }), 3_000, null);
    await expect(invoke('local-db:bots:dm-thread:list', root)).resolves.toMatchObject([{ sessionId: topic.sessionId, replyCount: 1 }]);
    await expect(invoke('local-db:bots:get', 'bot-1')).resolves.toMatchObject({ sessions: expect.arrayContaining([expect.objectContaining({ id: topic.sessionId })]) });
    db.prepare('UPDATE messages SET agent_meta = ? WHERE id = ?').run(failedMeta, 'visible-root');
    const invalidated = snapshot();
    const withoutInvalidatedTopic = { sessions: expect.not.arrayContaining([expect.objectContaining({ id: topic.sessionId })]) };
    await expect(invoke('local-db:bots:get', 'bot-1')).resolves.toMatchObject(withoutInvalidatedTopic);
    await expect(invoke('local-db:bots:list', {})).resolves.toEqual(expect.arrayContaining([expect.objectContaining({ id: 'bot-1', ...withoutInvalidatedTopic })]));
    const remoteProfile = await runDeviceLinkInvokeContext({ controllerDeviceId: 'mobile-1', channel: 'local-db:bots:get' },
      () => h.handlers.get('local-db:bots:get')!({}, 'bot-1'));
    expect(remoteProfile).toMatchObject({ sessions: expect.not.arrayContaining([expect.objectContaining({ id: topic.sessionId })]) });
    await expect(ensure('visible-root')).resolves.toMatchObject({ ok: false, errorCode: 'ROOT_UNAVAILABLE' });
    await expect(invoke('local-db:bots:dm-thread:list', root)).resolves.toEqual([]);
    expect(snapshot()).toEqual(invalidated);
  });

  it('creates and recovers private topics through MCP and publishes the committed anchor', async () => {
    const canonical = async (botId: string) => (await invoke('local-db:bots:create-canonical-session', {
      botId, expectedCanonicalSessionId: null, expectedProfileVersion: 1,
    })).session.id as string;
    const chatId = await canonical('bot-1');
    await invoke('local-db:bots:create', { id: 'bot-2', name: 'Other teammate' });
    const otherChatId = await canonical('bot-2');
    let db = h.sqlite!;
    const insert = db.prepare('INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)');
    insert.run('own', 'own', chatId, 'user', JSON.stringify({ text: 'Own message' }), 1000);
    insert.run('foreign', 'foreign', otherChatId, 'user', JSON.stringify({ text: 'Other message' }), 1000);
    db.prepare("INSERT INTO sessions (id, source, status, created_at, updated_at) VALUES ('task', 'maker', 'active', 1, 1)").run();
    const context: LiziMcpSessionContext = { agentKind: 'pi', workingDir: h.userDataDir, sessionId: chatId, sessionInstanceId: 'turn' };
    let guest = false;
    const created = vi.fn();
    const anchor = vi.fn((message: { id: string }) => {
      expect(h.sqlite!.prepare('SELECT id FROM messages WHERE id = ?').get(message.id)).toBeDefined();
    });
    const open = async () => {
      const server = createXdtHelperMcpServer({
        resolveSurface: ({ sessionId }) => resolveHelperSurface(getCurrentDbClientSnapshot()!.client, sessionId),
        async sendToSession({ targetSessionId, dispatcherSessionId }) {
          expect(dispatcherSessionId).toBe(chatId);
          const target = db.prepare("SELECT title FROM sessions WHERE id = ? AND status = 'active'").get(targetSessionId) as
            { title: string } | undefined;
          if (!target || !targetSessionId) return { ok: false, errorCode: 'NOT_FOUND', message: 'Topic unavailable' };
          return { ok: true, targetSessionId, agentKind: 'pi', wakeKind: 'queued', targetTitle: target.title, targetLastUserSendAt: null };
        },
        botDmThreads: createBotDmThreadToolCallbacks({
          capture: () => guest ? undefined : { assertCurrent() {}, assertOwnerCurrent() {} },
          createPorts: () => ({
            userDataDir: h.userDataDir,
            readPrimaryRoute: async () => ({ harness: 'pi', providerId: 'xd', model: 'z-ai/glm-5.3-flash', effort: 'high', fastMode: false }),
            async syncBotLanePermission() {},
            async syncBotLinkedLanePermissions() {},
            onCreated: created,
            onAnchor: anchor,
          }),
        }),
      }, { agentKind: 'pi', workingDir: h.userDataDir, getSessionContext: () => context });
      const client = new Client({ name: 'buddy-topic-regression', version: '1' });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      return {
        async call(name: string, args: object = {}) {
          const response = await client.callTool({ name: 'call_tool', arguments: { name, args } });
          const content = (response.content as Array<{ text: string }>)[0];
          return JSON.parse(content.text);
        },
        async close() { await client.close(); await server.close(); },
      };
    };
    let mcp = await open();
    try {
      await expect(mcp.call('list_dm_threads')).resolves.toMatchObject({ ok: true, threads: [] });
      for (const root_client_id of ['missing', 'foreign']) {
        await expect(mcp.call('ensure_dm_thread', { root_client_id }))
          .resolves.toMatchObject({ ok: false, errorCode: 'ROOT_UNAVAILABLE' });
      }
      context.sessionId = 'task';
      await expect(mcp.call('list_dm_threads')).resolves.toMatchObject({ ok: false });
      context.sessionId = chatId;
      guest = true;
      await expect(mcp.call('ensure_dm_thread', { root_client_id: 'own' })).resolves.toMatchObject({ ok: false });
      guest = false;
      const args = { summary: 'Plan the launch', idempotency_key: 'launch' };
      db.exec(`CREATE TEMP TRIGGER reject_topic BEFORE INSERT ON bot_session_links
        WHEN NEW.role = 'thread' BEGIN SELECT RAISE(ABORT, 'test rollback'); END`);
      const failed = await mcp.call('ensure_dm_thread', args);
      expect(failed).toMatchObject({ ok: false, errorCode: 'INTERNAL' });
      expect(db.prepare('SELECT id FROM messages WHERE session_id = ? AND role = ?').all(chatId, 'assistant')).toEqual([]);
      expect(db.prepare("SELECT id FROM sessions WHERE title = 'Plan the launch'").all()).toEqual([]);
      expect(anchor).not.toHaveBeenCalled();
      expect(created).not.toHaveBeenCalled();
      db.exec('DROP TRIGGER reject_topic');
      const write = h.tx!;
      h.tx = async (name, payload, assertCommit) => {
        let checks = 0;
        return write(name, payload, () => {
          if (++checks === 2) throw Object.assign(new Error('Turn changed at commit'), { code: 'PERMISSION_DENIED' });
          assertCommit?.();
        });
      };
      try {
        await expect(mcp.call('ensure_dm_thread', args)).resolves.toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
        expect(db.prepare('SELECT id FROM messages WHERE session_id = ? AND role = ?').all(chatId, 'assistant')).toEqual([]);
        expect(db.prepare("SELECT id FROM sessions WHERE title = 'Plan the launch'").all()).toEqual([]);
        expect(created).not.toHaveBeenCalled();
      } finally { h.tx = write; }
      const [first, second] = await Promise.all([mcp.call('ensure_dm_thread', args), mcp.call('ensure_dm_thread', args)]);
      expect(first).toMatchObject({ ok: true, root_session_id: chatId, session_url: expect.stringContaining('cindy://') });
      expect(second).toMatchObject({ ok: true, thread_session_id: first.thread_session_id, root_client_id: first.root_client_id });
      expect([first.created, second.created].sort()).toEqual([false, true]);
      expect(anchor).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: chatId, clientId: first.root_client_id, content: args.summary }));
      expect(created).toHaveBeenCalledExactlyOnceWith(first.thread_session_id, args.summary, args.summary);
      await expect(mcp.call('send_to_session', { target_session_id: first.thread_session_id, message: 'Continue in the topic' }))
        .resolves.toMatchObject({ ok: true, target_session_id: first.thread_session_id });
      await expect(invoke('local-db:bots:dm-thread:list', { botId: 'bot-1', rootSessionId: chatId }))
        .resolves.toMatchObject([{ sessionId: first.thread_session_id, replyCount: 0 }]);
      await expect(mcp.call('ensure_dm_thread', { ...args, summary: 'Different plan' }))
        .resolves.toMatchObject({ ok: false, errorCode: 'IDEMPOTENCY_CONFLICT' });
      context.sessionId = first.thread_session_id;
      const existing = await mcp.call('ensure_dm_thread', { root_client_id: 'own' });
      expect(existing).toMatchObject({ ok: true, created: true, root_client_id: 'own', root_session_id: chatId });
      await mcp.close();
      const filename = join(h.userDataDir, 'dm-topic-restart.sqlite');
      await db.backup(filename);
      db.close();
      db = new Database(filename);
      attachFixtureDatabase(db);
      h.ownerScopeKey = 'owner-a:2';
      mcp = await open();
      await expect(mcp.call('ensure_dm_thread', args)).resolves.toMatchObject({ ok: true, created: false, thread_session_id: first.thread_session_id });
      await expect(mcp.call('list_dm_threads')).resolves.toMatchObject({ ok: true, threads: expect.arrayContaining([
        expect.objectContaining({ thread_session_id: first.thread_session_id }),
        expect.objectContaining({ thread_session_id: existing.thread_session_id }),
      ]) });
      db.prepare("UPDATE messages SET rewind_at = 5000 WHERE client_id = 'own'").run();
      await expect(mcp.call('ensure_dm_thread', { root_client_id: 'own' }))
        .resolves.toMatchObject({ ok: false, errorCode: 'ROOT_UNAVAILABLE' });
      db.prepare('UPDATE sessions SET cleared_at = ? WHERE id = ?').run(Date.now(), chatId);
      await expect(mcp.call('list_dm_threads')).resolves.toMatchObject({ ok: false });
      context.sessionId = chatId;
      await expect(mcp.call('ensure_dm_thread', args)).resolves.toMatchObject({ ok: false, errorCode: 'ROOT_UNAVAILABLE' });
    } finally { await mcp.close(); }
  });

  it('keeps active private topics in the profile while the companion is paused', async () => {
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 1,
    });
    const chatId = created.session.id as string;
    const insert = h.sqlite!.prepare('INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)');
    insert.run('own', 'own', chatId, 'user', JSON.stringify({ text: 'Own message' }), 1_000);
    const ensured = await invoke('local-db:bots:dm-thread:ensure', { botId: 'bot-1', rootSessionId: chatId, rootClientId: 'own' });
    expect(ensured).toMatchObject({ ok: true, created: true });
    insert.run('topic-reply', 'topic-reply', ensured.sessionId, 'user', JSON.stringify({ text: 'Topic reply' }), 2_000);
    const topic = { id: ensured.sessionId, role: 'thread', status: 'active' };
    const sessionsContainTopic = (value: unknown) => (value as { sessions: unknown[] }).sessions
      .some((session) => (session as { id?: unknown }).id === topic.id);
    await expect(invoke('local-db:bots:get', 'bot-1')).resolves.toMatchObject({
      sessions: expect.arrayContaining([expect.objectContaining(topic)]),
    });
    h.sqlite!.prepare("UPDATE bot_profiles SET status = 'paused' WHERE id = 'bot-1'").run();
    const local = await invoke('local-db:bots:get', 'bot-1');
    expect(local).toMatchObject({ status: 'paused' });
    expect(sessionsContainTopic(local)).toBe(true);
    const listed = await invoke('local-db:bots:list', undefined);
    const localProfile = listed.find((profile: { id: string }) => profile.id === 'bot-1');
    expect(localProfile).toMatchObject({ status: 'paused' });
    expect(sessionsContainTopic(localProfile)).toBe(true);
    const remoteProfile = await runDeviceLinkInvokeContext({ controllerDeviceId: 'mobile-1', channel: 'local-db:bots:get' },
      () => h.handlers.get('local-db:bots:get')!({}, 'bot-1'));
    expect(remoteProfile).toMatchObject({ status: 'paused', dmThreadsSupported: true });
    expect(sessionsContainTopic(remoteProfile)).toBe(true);
    await expect(invoke('local-db:bots:dm-thread:list', { botId: 'bot-1', rootSessionId: chatId }))
      .resolves.toMatchObject([{ sessionId: ensured.sessionId, replyCount: 1 }]);
  });

  it('gives the companion the quoted message of a quote reply, re-read from its own chat', async () => {
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 1,
    });
    const chatId = created.session.id;
    h.sqlite!.prepare('INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('m-quoted', 'quoted-1', chatId, 'assistant', JSON.stringify('Ship the launch post on Friday.'), 1_000);
    const { readReplyQuoteNote } = await import('../../../maker-ipc/chatReplyQuoteNote');
    const sent = (replyQuote: unknown) => JSON.stringify({ text: 'Why Friday?', images: [], files: [], replyQuote });
    const note = await readReplyQuoteNote(chatId, sent({ clientId: 'quoted-1', role: 'assistant', excerpt: 'forged' }));
    expect(note?.text).toContain('Ship the launch post on Friday.');
    expect(note?.text).not.toContain('forged');
    await expect(readReplyQuoteNote(chatId, sent({ clientId: 'quoted-1', role: 'system', excerpt: '' }))).resolves.toBeNull();
    await expect(readReplyQuoteNote(chatId, JSON.stringify({ text: 'no quote', images: [], files: [] }))).resolves.toBeNull();
    expect((await readReplyQuoteNote('other-session', sent({ clientId: 'quoted-1', role: 'assistant', excerpt: '' })))?.text)
      .toContain('不可用');
    h.sqlite!.prepare("UPDATE messages SET rewind_at = 5000 WHERE id = 'm-quoted'").run();
    const rewound = await readReplyQuoteNote(chatId, sent({ clientId: 'quoted-1', role: 'assistant', excerpt: '' }));
    expect(rewound?.text).toContain('不可用');
    expect(rewound?.text).not.toContain('Ship the launch post');
    h.sqlite!.prepare('INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('m-image', 'image-1', chatId, 'user', JSON.stringify({ text: '', images: [{ url: `xdt-image://${chatId}/chart.png`, originalName: 'chart.png' }], files: [] }), 2_000);
    const imageOnly = await readReplyQuoteNote(chatId, sent({ clientId: 'image-1', role: 'user', excerpt: 'chart.png' }));
    expect(imageOnly?.text).toContain('chart.png');
    expect(imageOnly?.text).not.toContain('不可用');
    const { prependPrivateChatContext } = await import('../../../maker-ipc/privateChatContext');
    const path = join(h.userDataDir, 'chart.png');
    writeFileSync(path, Buffer.from('image fixture'));
    const url = `xdt-image://${chatId}/chart.png`;
    const image = { type: 'image', path, mimeType: 'image/png', managedUrl: url };
    const prepare = vi.fn(async () => ({ type: 'user' as const, content: [image] }));
    const wire = await prependPrivateChatContext('Explain the chart', imageOnly!, chatId, prepare);
    expect(prepare).toHaveBeenCalledWith(chatId, { type: 'user', content: [{ type: 'image', path: url }] });
    expect(wire).toMatchObject({ content: [expect.objectContaining({ type: 'text' }), { type: 'text', text: 'Explain the chart' }, image] });
    prepare.mockClear();
    const denied = await prependPrivateChatContext('why?', {
      ...imageOnly!, imageUrls: ['xdt-image://another-session/chart.png', '/tmp/chart.png'],
    }, chatId, prepare);
    expect(denied).toContain('部分背景图片未随本轮送达');
    expect(prepare).not.toHaveBeenCalled();
    expect(await prependPrivateChatContext({ type: 'user', content: [image] }, imageOnly!, chatId, prepare))
      .toMatchObject({ content: [expect.objectContaining({ type: 'text' }), image] });
    expect(prepare).not.toHaveBeenCalled();
    const { recordBlob } = await import('../../../cindy-media/ledger');
    const hash = 'f'.repeat(64);
    const managedUrl = `cindy-media://blobs/${hash}.png`;
    const context = { ...imageOnly!, imageUrls: [managedUrl] };
    expect(await prependPrivateChatContext('why?', context, chatId, prepare)).toContain('部分背景图片未随本轮送达');
    expect(prepare).not.toHaveBeenCalled();
    await recordBlob({ hash, ext: 'png', mimeType: 'image/png', bytes: 13 }, context.owner.client.drizzle);
    h.sqlite!.prepare('INSERT INTO media_refs (id, hash, ref_kind, ref_id, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('quoted-chart', hash, 'session-attachment', chatId, Date.now());
    prepare.mockResolvedValue({ type: 'user', content: [{ ...image, managedUrl }] });
    expect(await prependPrivateChatContext('why?', context, chatId, prepare))
      .toMatchObject({ content: [expect.anything(), expect.anything(), { type: 'image', managedUrl }] });
    h.ownerScopeKey = 'other';
    await expect(prependPrivateChatContext('why?', context, chatId, prepare)).rejects.toThrow('OWNER_CHANGED');
  });

  it('records runtime preparation separately from successful Agent startup', async () => {
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1',
      expectedCanonicalSessionId: null,
      expectedProfileVersion: 1,
    });
    const snapshot = await hydrateBotProfileRuntime({
      id: created.session.id,
      agentKind: 'pi',
      workingDir: created.session.workingDir,
      workspaceKind: 'dialogue',
      model: 'grok-4.5',
      permissionMode: 'bypassPermissions',
    });

    expect(snapshot).toMatchObject({
      botId: 'bot-1',
      sessionId: created.session.id,
      profileVersion: 1,
      resolutionStatus: 'applied',
    });
    expect(
      h
        .sqlite!.prepare(
          'SELECT status, prepared_at AS preparedAt, applied_at AS appliedAt, failed_at AS failedAt FROM bot_runtime_snapshots WHERE id = ?',
        )
        .get(snapshot!.snapshotId),
    ).toMatchObject({
      status: 'prepared',
      appliedAt: null,
      failedAt: null,
    });

    await expect(markBotProfileRuntimeApplied(snapshot!)).resolves.toBe(true);
    expect(
      h
        .sqlite!.prepare(
          'SELECT status, applied_at AS appliedAt, failed_at AS failedAt FROM bot_runtime_snapshots WHERE id = ?',
        )
        .get(snapshot!.snapshotId),
    ).toMatchObject({
      status: 'applied',
      failedAt: null,
    });
    expect(
      h
        .sqlite!.prepare(
          'SELECT event_type FROM bot_lifecycle_events WHERE bot_id = ? ORDER BY created_at ASC',
        )
        .all('bot-1'),
    ).toEqual(
      expect.arrayContaining([
        { event_type: 'runtime-prepared' },
        { event_type: 'runtime-applied' },
      ]),
    );
    expect(
      h.sqlite!.prepare('SELECT attention_reason, attention_at FROM bot_profiles WHERE id = ?')
        .get('bot-1'),
    ).toEqual({ attention_reason: null, attention_at: null });
  });

  it('freezes only Bot Home and USER memory references into the runtime snapshot', async () => {
    await invoke('local-db:bots:update', {
      id: 'bot-1',
      userContextSource: 'Call the user Chris. Prefer concise Chinese updates.',
      capabilities: { memory: true },
    });
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1',
      expectedCanonicalSessionId: null,
      expectedProfileVersion: 2,
    });
    const opts: MakerSessionCreateOpts = {
      id: created.session.id,
      agentKind: 'pi',
      workingDir: created.session.workingDir,
      workspaceKind: 'dialogue',
      model: 'grok-4.5',
      permissionMode: 'bypassPermissions',
    };
    const readMemoryIndex = vi.fn(async (scopeKey: string) =>
      scopeKey.startsWith('bot:') ? '# Bot facts\n- Durable fact' : '# Project facts\n- Read only',
    );

    const snapshot = await hydrateBotProfileRuntime(opts, { readMemoryIndex });

    expect(snapshot?.memoryRefs).toEqual([
      expect.objectContaining({ kind: 'bot', access: 'read-write', status: 'captured' }),
      expect.objectContaining({ kind: 'user', access: 'read-only', status: 'captured' }),
    ]);
    expect(opts.makerMemoryIndexSnapshot).toContain('## Bot Memory');
    expect(opts.makerMemoryIndexSnapshot).toContain('Durable fact');
    expect(opts.makerMemoryIndexSnapshot).not.toContain('Project Memory');
    expect(opts.makerMemoryIndexSnapshot).toContain('only durable memory for this Bot');
    expect(opts.botUserProfilePrompt).toContain('## User Profile');
    expect(opts.botUserProfilePrompt).toContain('Call the user Chris');
    const row = h
      .sqlite!.prepare(
        `SELECT configured_json AS configuredJson, resolved_json AS resolvedJson
         FROM bot_runtime_snapshots WHERE id = ?`,
      )
      .get(snapshot!.snapshotId) as { configuredJson: string; resolvedJson: string };
    const configured = JSON.parse(row.configuredJson) as Record<string, unknown>;
    const resolved = JSON.parse(row.resolvedJson) as { memoryRefs: Array<Record<string, unknown>> };
    expect(configured).toMatchObject({
      schemaVersion: 1,
      profile: {
        botId: 'bot-1',
        version: 2,
        userContextSha256: testSha256('Call the user Chris. Prefer concise Chinese updates.'),
      },
      execution: {
        agentKind: 'pi',
        model: 'grok-4.5',
        providerId: null,
        permissionMode: 'bypassPermissions',
        workspaceKind: 'dialogue',
        remote: false,
      },
      memory: true,
    });
    expect(resolved.memoryRefs).toHaveLength(2);
    expect(row.resolvedJson).not.toContain('Durable fact');
    expect(row.resolvedJson).not.toContain('Call the user Chris');
  });

  it('degrades without blocking when a frozen memory source cannot be read', async () => {
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1',
      expectedCanonicalSessionId: null,
      expectedProfileVersion: 1,
    });
    const opts: MakerSessionCreateOpts = {
      id: created.session.id,
      agentKind: 'pi',
      workingDir: created.session.workingDir,
      workspaceKind: 'dialogue',
      model: 'grok-4.5',
      permissionMode: 'bypassPermissions',
    };

    const snapshot = await hydrateBotProfileRuntime(opts, {
      readMemoryIndex: async (scopeKey) => {
        if (scopeKey.startsWith('bot:')) throw new Error('memory unavailable');
        return '';
      },
    });

    expect(snapshot?.resolutionStatus).toBe('degraded');
    expect(snapshot?.memoryRefs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'bot', status: 'unavailable' }),
      ]),
    );
    expect(snapshot?.memoryRefs.some((ref) => ref.kind === 'project')).toBe(false);
  });

  it('keeps Bot Home Memory independent from the global Maker Memory switch', async () => {
    await invoke('local-db:bots:update', { id: 'bot-1', capabilities: { memory: true } });
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1',
      expectedCanonicalSessionId: null,
      expectedProfileVersion: 2,
    });
    const makeOpts = (): MakerSessionCreateOpts => ({
      id: created.session.id,
      agentKind: 'pi',
      workingDir: created.session.workingDir,
      workspaceKind: 'dialogue',
      model: 'grok-4.5',
      permissionMode: 'bypassPermissions',
    });

    const engineOff = makeOpts();
    engineOff.makerMemoryEnabled = false;
    await hydrateBotProfileRuntime(engineOff, {
      readMemoryIndex: async () => '# Bot facts\n- Durable fact',
    }, { persistSnapshot: false });
    expect(engineOff.makerMemoryEnabled).toBe(true);
    expect(engineOff.makerMemoryIndexSnapshot).toContain('Durable fact');

    const engineOn = makeOpts();
    engineOn.makerMemoryEnabled = true;
    await hydrateBotProfileRuntime(engineOn, {
      readMemoryIndex: async () => '# Bot facts\n- Durable fact',
    }, { persistSnapshot: false });
    expect(engineOn.makerMemoryEnabled).toBe(true);
    expect(engineOff.makerMemoryScopeKey).toBe(engineOn.makerMemoryScopeKey);
  });

  it('refuses to start a remote Bot when its native Skill catalog is unavailable', async () => {
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1',
      expectedCanonicalSessionId: null,
      expectedProfileVersion: 1,
    });
    const opts: MakerSessionCreateOpts = {
      id: created.session.id,
      agentKind: 'pi',
      workingDir: '/srv/cindy-bot',
      remoteHostId: 'remote-host-1',
      workspaceKind: 'dialogue',
      model: 'grok-4.5',
      permissionMode: 'bypassPermissions',
    };

    await expect(hydrateBotProfileRuntime(opts, {
      listSkills: async () => {
        throw new Error('remote catalog unavailable');
      },
    })).rejects.toThrow('remote catalog unavailable');

    const snapshots = h.sqlite!
      .prepare('SELECT id FROM bot_runtime_snapshots WHERE session_id = ?')
      .all(created.session.id);
    expect(snapshots).toEqual([]);
  });

  it.each([
    { agentKind: 'codex' as const, helperEnabled: true },
    { agentKind: 'claude-code' as const, helperEnabled: true },
    { agentKind: 'codex' as const, helperEnabled: false },
    { agentKind: 'claude-code' as const, helperEnabled: false },
  ])('resolves remote capabilities and helper guidance from the same catalog ($agentKind, helper=$helperEnabled)', async ({ agentKind, helperEnabled }) => {
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1',
      expectedCanonicalSessionId: null,
      expectedProfileVersion: 1,
    });
    const inputs: Array<{ kind: string; remoteHostId?: string }> = [];
    const opts: MakerSessionCreateOpts = {
      id: created.session.id,
      agentKind,
      workingDir: '/srv/cindy-bot',
      remoteHostId: 'remote-host-1',
      workspaceKind: 'project',
      model: 'gpt-5.4',
      permissionMode: 'ask',
    };

    await hydrateBotProfileRuntime(opts, {
      listSkills: async (input) => {
        inputs.push({ kind: 'skills', remoteHostId: input.remoteHostId });
        return [];
      },
      listMcpServers: async (input) => {
        inputs.push({ kind: 'mcp', remoteHostId: input.remoteHostId });
        return [];
      },
      listToolsets: async (input) => {
        inputs.push({ kind: 'toolsets', remoteHostId: input.remoteHostId });
        return [{
          id: 'xdt_helper', name: 'Helper', essential: true,
          available: helperEnabled && isBotToolsetAvailableOnTarget({
            ...input, agentKind: requireBuiltinAgentKind(input.agentKind, 'teammate tools'), toolsetId: 'xdt_helper',
          }),
        }];
      },
    });

    expect(inputs).toEqual([
      { kind: 'skills', remoteHostId: 'remote-host-1' },
      { kind: 'mcp', remoteHostId: 'remote-host-1' },
      { kind: 'toolsets', remoteHostId: 'remote-host-1' },
    ]);
    const policy = opts.botRuntimeProfile!.toolsetPolicy;
    const allowed = resolveBotAllowedBuiltinPluginIds(policy.catalog, policy.configured);
    expect(allowed.includes('xdt_helper')).toBe(helperEnabled);
    expect(opts.botProfileContextPrompt?.includes('`list_agents`')).toBe(helperEnabled);
    expect(opts.botProfileContextPrompt?.includes('`find_teammate_capabilities`')).toBe(helperEnabled);
    expect(opts.botProfileContextPrompt).not.toContain('ghost_list');
    expect(opts.botProfileContextPrompt).not.toContain('ghost_call');
  });

  it('keeps plugin discovery guidance for remote Pi because cindy is tunneled', async () => {
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1',
      expectedCanonicalSessionId: null,
      expectedProfileVersion: 1,
    });
    const opts: MakerSessionCreateOpts = {
      id: created.session.id,
      agentKind: 'pi',
      workingDir: '/srv/cindy-bot',
      remoteHostId: 'remote-host-1',
      workspaceKind: 'project',
      model: 'grok-4.5',
      permissionMode: 'ask',
    };

    await hydrateBotProfileRuntime(opts, {
      listSkills: async () => [],
      listMcpServers: async () => [],
      listToolsets: async () => [{
        id: 'xdt_helper', name: 'Helper', essential: true, available: true,
      }],
    });

    expect(opts.botProfileContextPrompt).toContain('`find_teammate_capabilities`');
    expect(opts.botProfileContextPrompt).toContain('ghost_list');
    expect(opts.botProfileContextPrompt).toContain('ghost_call');
  });

  it('inherits MCP and tools while preserving the companion Skill selection', async () => {
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1',
      expectedCanonicalSessionId: null,
      expectedProfileVersion: 1,
    });
    const opts: MakerSessionCreateOpts = {
      id: created.session.id,
      agentKind: 'pi',
      workingDir: created.session.workingDir,
      workspaceKind: 'dialogue',
      model: 'grok-4.5',
      permissionMode: 'ask',
    };

    await hydrateBotProfileRuntime(opts, {
      listSkills: async () => [
        {
          name: 'research',
          path: '/skills/research/SKILL.md',
          enabled: true,
          runtimeCommandName: 'skill:research',
        },
      ],
      fingerprintSkillSource: async () => 'a'.repeat(64),
      listMcpServers: async () => [
        {
          name: 'docs',
          source: 'custom',
          available: true,
        },
      ],
      listToolsets: async () => [
        {
          id: 'browser',
          name: 'Browser',
          available: true,
        },
      ],
    });

    expect(opts.botRuntimeProfile).toMatchObject({
      skillPolicy: {
        mode: 'allowlist',
        configured: [],
        catalog: [expect.objectContaining({ name: 'research' })],
      },
      mcpPolicy: { mode: 'allowlist', configured: ['docs'] },
      toolsetPolicy: { mode: 'allowlist', configured: ['browser'] },
    });
  });

  it.each([
    { versioned: false, selected: true, mode: 'inherit', expectedMcp: ['docs', 'mail'], expectedTools: ['browser', 'calendar'] },
    { versioned: false, selected: false, mode: 'inherit', expectedMcp: ['docs', 'mail'], expectedTools: ['browser', 'calendar'] },
    { versioned: true, selected: false, mode: 'allowlist', expectedMcp: [], expectedTools: [] },
    { versioned: true, selected: true, mode: 'allowlist', expectedMcp: ['docs'], expectedTools: ['browser'] },
  ])('keeps stored capability selections consistent in settings and runtime: %j', async (entry) => {
    const row = h.sqlite!.prepare('SELECT capabilities_json FROM bot_profile_versions WHERE bot_id = ? AND version = 1')
      .get('bot-1') as { capabilities_json: string };
    const config = { ...JSON.parse(row.capabilities_json),
      toolsetMode: 'allowlist', toolsets: entry.selected ? ['browser'] : [],
      mcpMode: 'allowlist', mcpServers: entry.selected ? ['docs'] : [],
    };
    if (entry.versioned) config.toolCapabilityVersion = 1;
    else delete config.toolCapabilityVersion;
    h.sqlite!.prepare('UPDATE bot_profile_versions SET capabilities_json = ? WHERE bot_id = ? AND version = 1')
      .run(JSON.stringify(config), 'bot-1');
    const loaded = await invoke('local-db:bots:get', 'bot-1');
    expect(loaded.capabilities).toMatchObject({ toolsetMode: entry.mode, mcpMode: entry.mode });
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 1,
    });
    const opts: MakerSessionCreateOpts = {
      id: created.session.id, agentKind: 'pi', workingDir: created.session.workingDir,
      workspaceKind: 'dialogue', model: 'grok-4.5', permissionMode: 'ask',
    };
    await hydrateBotProfileRuntime(opts, {
      listSkills: async () => [],
      listMcpServers: async () => ['docs', 'mail'].map(name => ({ name, source: 'custom', available: true })),
      listToolsets: async () => ['browser', 'calendar'].map(id => ({ id, name: id, available: true })),
    });
    expect(opts.botRuntimeProfile).toMatchObject({
      mcpPolicy: { mode: 'allowlist', configured: entry.expectedMcp },
      toolsetPolicy: { mode: 'allowlist', configured: entry.expectedTools },
    });
  });

  it.each(['canonical', 'channel', 'thread'])('refreshes shared learned resources in a running %s chat', async role => {
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => ++now);
    try {
      const created = await invoke('local-db:bots:create-canonical-session', {
        botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 1,
      });
      h.sqlite!.prepare('UPDATE bot_session_links SET role=? WHERE session_id=?').run(role, created.session.id);
      const makeOpts = (): MakerSessionCreateOpts => ({
        id: created.session.id, agentKind: 'codex', workingDir: created.session.workingDir,
        workspaceKind: 'dialogue', model: 'gpt-5', permissionMode: 'bypassPermissions',
      });
      let index = '# Memory\n';
      let updatedAt = 'v1';
      const deps = {
        readMemoryIndex: async () => index,
        listOwnSkills: async () => ({ pluginRoot: '/skills', skills: [{
          name: 'report', description: 'A verified report format', path: '/skills/report', updatedAt,
        }] }),
      };
      const initial = await hydrateBotProfileRuntime(makeOpts(), deps);
      await markBotProfileRuntimeApplied(initial!);
      expect((await hydrateBotProfileRuntime(makeOpts(), deps))?.runtimeEpochChanged).toBe(false);
      index += '- [Conclusion first](feedback_conclusion.md)\n';
      const changed = await hydrateBotProfileRuntime(makeOpts(), deps);
      expect(changed?.runtimeEpochChanged).toBe(true);
      await markBotProfileRuntimeApplied(changed!);
      expect((await hydrateBotProfileRuntime(makeOpts(), deps))?.runtimeEpochChanged).toBe(false);
      updatedAt = 'v2';
      expect((await hydrateBotProfileRuntime(makeOpts(), deps))?.runtimeEpochChanged).toBe(true);
    } finally {
      clock.mockRestore();
    }
  });

  it('keeps rebuilding on refresh signals until an applied baseline exists', async () => {
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => ++now);
    try {
      const created = await invoke('local-db:bots:create-canonical-session', {
        botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 1,
      });
      const makeOpts = (): MakerSessionCreateOpts => ({
        id: created.session.id, agentKind: 'codex', workingDir: created.session.workingDir,
        workspaceKind: 'dialogue', model: 'gpt-5', permissionMode: 'bypassPermissions',
      });
      await hydrateBotProfileRuntime(makeOpts());
      await invoke('local-db:bots:update', { id: 'bot-1', capabilities: { inputHandoff: false } });
      const noBaseline = await hydrateBotProfileRuntime(makeOpts(), {}, { persistSnapshot: false });
      expect(noBaseline?.runtimeEpochChanged).toBe(false);
      expect(botRuntimeRefreshNeedsReplacement(noBaseline)).toBe(true);

      await markBotProfileRuntimeApplied((await hydrateBotProfileRuntime(makeOpts()))!);
      const unchanged = await hydrateBotProfileRuntime(makeOpts(), {}, { persistSnapshot: false });
      expect(botRuntimeRefreshNeedsReplacement(unchanged)).toBe(false);
    } finally {
      clock.mockRestore();
    }
  });

  it('refreshes canonical Skill resources in place when their fingerprint changes', async () => {
    await invoke('local-db:bots:update', {
      id: 'bot-1',
      capabilities: { skills: ['release'], skillMode: 'allowlist' },
    });
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1',
      expectedCanonicalSessionId: null,
      expectedProfileVersion: 2,
    });
    const makeOpts = (): MakerSessionCreateOpts => ({
      id: created.session.id,
      agentKind: 'pi',
      workingDir: created.session.workingDir,
      workspaceKind: 'dialogue',
      model: 'grok-4.5',
      permissionMode: 'bypassPermissions',
    });
    const listSkills = async () => [{
      name: 'release',
      path: '/skills/release/SKILL.md',
      enabled: true,
      runtimeCommandName: 'skill:release',
    }];

    const first = await hydrateBotProfileRuntime(makeOpts(), {
      listSkills,
      readSkillSource: async () => '# Release\nVersion one',
    });
    await markBotProfileRuntimeApplied(first!);

    const resumed = await hydrateBotProfileRuntime(makeOpts(), {
      listSkills,
      readSkillSource: async () => '# Release\nVersion one',
    });
    expect(resumed?.runtimeEpochChanged).toBe(false);
    expect(resumed?.resolvedSkillEntries).toEqual([
      expect.objectContaining({
        runtimeCommandName: 'skill:release',
        contentSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      }),
    ]);

    const refreshed = await hydrateBotProfileRuntime(makeOpts(), {
      listSkills,
      readSkillSource: async () => '# Release\nVersion two',
    });
    expect(refreshed?.sessionId).toBe(created.session.id);
    expect(refreshed?.resolvedSkillEntries).toEqual([
      expect.objectContaining({
        runtimeCommandName: 'skill:release',
        contentSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      }),
    ]);
    expect(refreshed?.resolvedSkillEntries[0]?.contentSha256).not.toBe(
      resumed?.resolvedSkillEntries[0]?.contentSha256,
    );
    expect(refreshed?.runtimeEpochChanged).toBe(true);
  });

  it('mounts the Bot\'s own learned Skills into the next task', async () => {
    await invoke('local-db:bots:update', {
      id: 'bot-1',
      capabilities: { skills: [], skillMode: 'inherit' },
    });
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1',
      expectedCanonicalSessionId: null,
      expectedProfileVersion: 2,
    });
    const opts: MakerSessionCreateOpts = {
      id: created.session.id,
      agentKind: 'pi',
      workingDir: created.session.workingDir,
      workspaceKind: 'dialogue',
      model: 'grok-4.5',
      permissionMode: 'bypassPermissions',
    };

    await hydrateBotProfileRuntime(opts, {
      listSkills: async () => [],
      listOwnSkills: async ({ botId }) => ({
        baseline: { pluginRoot: '/userdata/managed-teammate-skills/v1', skill: {
          name: 'teammate-guide', description: 'Shared baseline',
          path: '/userdata/managed-teammate-skills/v1/skills/teammate-guide',
          filePath: '/userdata/managed-teammate-skills/v1/skills/teammate-guide/SKILL.md',
        } },
        pluginRoot: `/userdata/bot-skills/${botId}`,
        skills: [{
          name: 'weekly-report',
          description: 'How I put the weekly report together',
          path: `/userdata/bot-skills/${botId}/skills/weekly-report`,
          filePath: `/userdata/bot-skills/${botId}/skills/weekly-report/SKILL.md`,
        }],
      }),
    }, { persistSnapshot: false });

    expect(opts.botRuntimeProfile?.skillPolicy.ownSkills).toEqual([
      { name: 'teammate-guide', description: 'Shared baseline',
        path: '/userdata/managed-teammate-skills/v1/skills/teammate-guide',
        filePath: '/userdata/managed-teammate-skills/v1/skills/teammate-guide/SKILL.md' },
      {
        name: 'weekly-report',
        description: 'How I put the weekly report together',
        path: '/userdata/bot-skills/bot-1/skills/weekly-report',
        filePath: '/userdata/bot-skills/bot-1/skills/weekly-report/SKILL.md',
      },
    ]);
    expect(opts.botRuntimeProfile?.skillPolicy.ownSkillPluginRoots).toEqual([
      '/userdata/managed-teammate-skills/v1',
      '/userdata/bot-skills/bot-1',
    ]);
    expect(opts.botProfileContextPrompt).toContain('Use `update_teammate_profile`');
    expect(opts.botProfileContextPrompt).not.toContain('direct the user to the teammate’s model settings');
    expect(opts.botProfileContextPrompt).toContain('Plugin logins go through `connect_account` cards on the trusted desktop.');
    expect(opts.botProfileContextPrompt).not.toContain('This remote runtime has no authorization cards');
    expect(opts.botRuntimeProfile?.skillPolicy.catalog).toEqual([]);
  });

  it.each(['pi', 'claude-code', 'codex'] as const)('does not advertise or mount local personal Skills on remote %s', async (agentKind) => {
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1',
      expectedCanonicalSessionId: null,
      expectedProfileVersion: 1,
    });
    const opts: MakerSessionCreateOpts = {
      id: created.session.id,
      agentKind,
      workingDir: created.session.workingDir,
      workspaceKind: 'dialogue',
      model: 'grok-4.5',
      permissionMode: 'bypassPermissions',
      remoteHostId: 'box',
    };

    await hydrateBotProfileRuntime(opts, {
      listSkills: async () => [],
      listToolsets: async () => [{ id: 'xdt_helper', name: 'Helper', available: true }],
      listOwnSkills: async () => ({
        pluginRoot: '/userdata/bot-skills/bot-1',
        skills: [{ name: 'weekly-report', description: '', path: '/userdata/bot-skills/bot-1/skills/weekly-report' }],
      }),
    }, { persistSnapshot: false });

    expect(opts.botRuntimeProfile?.skillPolicy.ownSkills).toBeUndefined();
    expect(opts.botRuntimeProfile?.skillPolicy.ownSkillPluginRoots).toBeUndefined();
    expect(opts.botProfileContextPrompt).not.toContain('`save_teammate_skill`');
    expect(opts.botProfileContextPrompt).not.toContain('`list_teammate_skills`');
    expect(opts.botProfileContextPrompt).not.toContain('then create or refine a useful personal Skill');
    expect(opts.botProfileContextPrompt).toContain('Personal Skill storage and learning are unavailable');
    expect(opts.botProfileContextPrompt).toContain('`create_teammate`');
    expect(opts.botProfileContextPrompt).toContain('`list_agents`');
    expect(opts.botProfileContextPrompt).toContain('Respect the memory switch');
    expect(opts.botProfileContextPrompt).toContain('Use `update_teammate_profile`');
    expect(opts.botProfileContextPrompt).not.toContain('direct the user to the teammate’s model settings');
    expect(opts.botProfileContextPrompt).not.toContain('Plugin logins go through `connect_account` cards');
    if (agentKind === 'pi') {
      expect(opts.botProfileContextPrompt).toContain('`ghost_list`, `ghost_info`, `ghost_call`');
      expect(opts.botProfileContextPrompt).toContain('This remote runtime has no authorization cards: point the user to the trusted desktop\'s Plugins page.');
    } else {
      expect(opts.botProfileContextPrompt).not.toContain('`ghost_call`');
    }
  });

  it.each(['canonical', 'delegation'] as const)('rejects remote %s personal Skill access before local storage or refresh', async (role) => {
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 1,
    });
    const sessionId = created.session.id;
    h.sqlite!.prepare('UPDATE sessions SET remote_host_id = ? WHERE id = ?').run('ssh-host', sessionId);
    h.sqlite!.prepare('UPDATE bot_session_links SET role = ? WHERE session_id = ?').run(role, sessionId);
    const userDataDir = join(h.userDataDir, `remote-skill-guard-${role}`);
    const requestRefresh = vi.fn(async () => true);
    const deps = { userDataDir, requestRefresh };
    const input = { callerSessionId: sessionId, name: 'Verified workflow', description: 'A reusable method', body: 'A verified sequence of steps.' };
    const rejected = { ok: false, errorCode: 'REMOTE_SKILLS_UNAVAILABLE' };
    expect(await listBotSkillsForSession({ callerSessionId: sessionId }, deps)).toMatchObject(rejected);
    expect(await saveBotSkillForSession(input, deps)).toMatchObject(rejected);
    expect(existsSync(userDataDir)).toBe(false);
    expect(requestRefresh).not.toHaveBeenCalled();

    h.sqlite!.prepare('UPDATE sessions SET remote_host_id = NULL WHERE id = ?').run(sessionId);
    expect(await saveBotSkillForSession(input, deps)).toMatchObject({ ok: true, effective: 'next-turn' });
    expect(await listBotSkillsForSession({ callerSessionId: sessionId }, deps)).toMatchObject({
      ok: true, skills: [expect.objectContaining({ name: input.name })],
    });
    expect(requestRefresh).toHaveBeenCalledTimes(1);
  });

  it('does not promise or mount a local Bot Home into a remote task', async () => {
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1',
      expectedCanonicalSessionId: null,
      expectedProfileVersion: 1,
    });
    const opts: MakerSessionCreateOpts = {
      id: created.session.id,
      agentKind: 'pi',
      workingDir: '/remote/workspace',
      workspaceKind: 'dialogue',
      model: 'grok-4.5',
      permissionMode: 'bypassPermissions',
      remoteHostId: 'box',
    };
    const readProfileFolder = vi.fn(async () => ({
      homeDir: '/local/userData/bots/bot-1',
      systemPromptOverride: 'local-only overlay',
    }));

    await hydrateBotProfileRuntime(opts, { readProfileFolder }, { persistSnapshot: false });

    expect(readProfileFolder).not.toHaveBeenCalled();
    expect(opts.writableDirs).toBeUndefined();
    expect(opts.extraDirs).toBeUndefined();
    expect(opts.botProfileContextPrompt).not.toContain('/local/userData/bots/bot-1');
    expect(opts.botProfileContextPrompt).not.toContain('local-only overlay');
  });

  it('lets a Bot resume its own task right after it learned something new', async () => {
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1',
      expectedCanonicalSessionId: null,
      expectedProfileVersion: 1,
    });
    const makeOpts = (): MakerSessionCreateOpts => ({
      id: created.session.id,
      agentKind: 'pi',
      workingDir: created.session.workingDir,
      workspaceKind: 'dialogue',
      model: 'grok-4.5',
      permissionMode: 'bypassPermissions',
    });

    const initial = makeOpts();
    const first = await hydrateBotProfileRuntime(initial, {
      listSkills: async () => [],
      listOwnSkills: async () => ({ pluginRoot: '/userdata/bot-skills/bot-1', skills: [] }),
    });
    expect(initial.botProfileContextPrompt).toContain('save_teammate_skill');
    await markBotProfileRuntimeApplied(first!);

    const resumed = makeOpts();
    await expect(hydrateBotProfileRuntime(resumed, {
      listSkills: async () => [],
      listOwnSkills: async () => ({
        pluginRoot: '/userdata/bot-skills/bot-1',
        skills: [{ name: 'weekly-report', description: '', path: '/userdata/bot-skills/bot-1/skills/weekly-report' }],
      }),
    })).resolves.toBeTruthy();
    expect(resumed.botRuntimeProfile?.skillPolicy.ownSkills).toHaveLength(1);
  });

  it('keeps a Bot startable when its own skill shelf cannot be read', async () => {
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1',
      expectedCanonicalSessionId: null,
      expectedProfileVersion: 1,
    });
    const opts: MakerSessionCreateOpts = {
      id: created.session.id,
      agentKind: 'pi',
      workingDir: created.session.workingDir,
      workspaceKind: 'dialogue',
      model: 'grok-4.5',
      permissionMode: 'bypassPermissions',
    };

    const snapshot = await hydrateBotProfileRuntime(opts, {
      listSkills: async () => [],
      listOwnSkills: async () => {
        throw new Error('disk unavailable');
      },
    }, { persistSnapshot: false });

    expect(snapshot?.resolutionStatus).toBe('degraded');
    expect(snapshot?.unavailableSkills).toEqual([]);
    expect(opts.botRuntimeProfile?.skillPolicy.ownSkills).toBeUndefined();
  });

  it('removes a Skill from the native runtime catalog when its source cannot be fingerprinted', async () => {
    await invoke('local-db:bots:update', {
      id: 'bot-1',
      capabilities: { skills: ['release'], skillMode: 'allowlist' },
    });
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1',
      expectedCanonicalSessionId: null,
      expectedProfileVersion: 2,
    });
    const opts: MakerSessionCreateOpts = {
      id: created.session.id,
      agentKind: 'pi',
      workingDir: created.session.workingDir,
      workspaceKind: 'dialogue',
      model: 'grok-4.5',
      permissionMode: 'bypassPermissions',
    };

    const snapshot = await hydrateBotProfileRuntime(opts, {
      listSkills: async () => [{
        name: 'release',
        path: '/skills/release/SKILL.md',
        enabled: true,
        runtimeCommandName: 'skill:release',
      }],
      fingerprintSkillSource: async () => {
        throw new Error('unreadable');
      },
    });

    expect(snapshot).toMatchObject({
      resolvedSkills: [],
      unavailableSkills: ['skill:release'],
      resolutionStatus: 'degraded',
    });
    expect(opts.botRuntimeProfile?.skillPolicy).toMatchObject({
      mode: 'allowlist',
      catalog: [expect.objectContaining({
        name: 'release',
        enabled: false,
        runtimeStatus: 'failed',
      })],
    });
  });

  it('discovers and joins existing capabilities without copying connection secrets or changing another Bot', async () => {
    const created = await invoke('local-db:bots:create-canonical-session', { botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 1 });
    const callerSessionId = created.session.id;
    const discovered = await findBotCapabilities({ callerSessionId, kind: 'mcp' });
    expect(discovered).toMatchObject({ ok: true, capabilities: [{ id: 'shared-docs', joined: true, available: true }] });
    expect(JSON.stringify(discovered)).not.toMatch(/FAKE_SECRET|example.invalid|Authorization/);
    await expect(selectBotCapability({ callerSessionId, kind: 'mcp', id: 'shared-docs', joined: true })).resolves.toMatchObject({ ok: true, effective: 'next-turn' });
    await expect(findBotCapabilities({ callerSessionId, kind: 'mcp' })).resolves.toMatchObject({ capabilities: [{ id: 'shared-docs', joined: true }] });
    expect(h.requestRuntimeRefresh).toHaveBeenCalledWith(callerSessionId, 'profile');
    await expect(selectBotCapability({ callerSessionId, kind: 'skill', id: 'release-check', joined: true })).resolves.toMatchObject({ ok: true });
    await expect(findBotCapabilities({ callerSessionId, kind: 'skill' })).resolves.toMatchObject({ capabilities: [{ id: 'release-check', joined: true }] });
    await expect(selectBotCapability({ callerSessionId, kind: 'mcp', id: 'shared-docs', joined: false })).resolves.toMatchObject({ ok: true, joined: false });
    await expect(findBotCapabilities({ callerSessionId, kind: 'skill' })).resolves.toMatchObject({ capabilities: [{ id: 'release-check', joined: true }] });
  });

  it('keeps an active official skill authoritative over its namesake until it is turned off', async () => {
    const created = await invoke('local-db:bots:create-canonical-session', { botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 1 });
    const input = { callerSessionId: created.session.id, kind: 'skill' as const, id: 'pr', joined: true };
    const serviceWith = (officialEnabled: boolean) => createBotCapabilityService({
      ...capabilityDeps,
      getMaker: () => ({ getSession: h.getSession, listAgentSkills: async () => ({ skills: [
        { kind: 'agent-skill' as const, name: 'pr', source: 'skill' as const, cindyOfficial: true, enabled: officialEnabled },
        { kind: 'agent-skill' as const, name: 'pr', source: 'user' as const, enabled: true },
      ] }) }),
    });
    await expect(serviceWith(true).select(input)).resolves.toMatchObject({ ok: false, errorCode: 'CAPABILITY_NOT_SELECTABLE' });
    await expect(serviceWith(false).select(input)).resolves.toMatchObject({ ok: true });
  });

  it.each(['skill', 'toolset-global', 'toolset-provider', 'mcp'] as const)(
    'revalidates newly added %s at the settings save boundary without blocking old references', async (scenario) => {
      const created = await invoke('local-db:bots:create-canonical-session', {
        botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 1,
      });
      let available = true;
      const kind = scenario.startsWith('toolset') ? 'toolset' as const : scenario as 'skill' | 'mcp';
      const id = kind === 'skill' ? 'release-check' : kind === 'toolset' ? 'calendar' : 'shared-docs';
      const field = kind === 'skill' ? 'skills' : kind === 'toolset' ? 'toolsets' : 'mcpServers';
      const patch = (ids: string[]) => kind === 'skill' ? { skills: ids } : { capabilities: { [field]: ids } };
      const listAgentSkills = vi.fn(async (_agentKind: AgentKind, opts: { forceReload?: boolean }) => ({
        skills: available || !opts.forceReload
          ? [{ kind: 'agent-skill' as const, source: 'user' as const, name: 'release-check', enabled: true }] : [],
      }));
      const resolveBotAgentKind = vi.fn(capabilityDeps.resolveBotAgentKind);
      const service = createBotCapabilityService({
        ...capabilityDeps, resolveBotAgentKind,
        getMaker: () => ({ listAgentSkills }),
        getPluginRegistry: () => ({
          getPlugins: getPluginRegistry().getPlugins,
          getEnableState: async (id, workingDir) => ({
            ...await getPluginRegistry().getEnableState(id, workingDir),
            effectiveEnabled: scenario !== 'toolset-global' || available,
          }),
        }),
        isBotToolsetAvailable: () => scenario !== 'toolset-provider' || available,
        listMcpServers: async (input) => available ? capabilityDeps.listMcpServers(input) : [],
      });
      h.validateCapabilityAdditions.mockImplementation(service.validateAdditions);
      await expect(service.list({ callerSessionId: created.session.id, kind })).resolves.toMatchObject({
        capabilities: expect.arrayContaining([expect.objectContaining({ id, available: true })]),
      });
      available = false;
      await expect(service.select({ callerSessionId: created.session.id, kind, id, joined: true }))
        .resolves.toMatchObject({ ok: false, errorCode: 'CAPABILITY_UNAVAILABLE' });
      await expect(invoke('local-db:bots:update', { id: 'bot-1', name: 'Unsaved name', ...patch([id]), capabilityBaseline: { [field]: [] } }))
        .rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      expect(h.sqlite!.prepare('SELECT current_version, display_name FROM bot_profiles WHERE id = ?').get('bot-1'))
        .toEqual({ current_version: 1, display_name: 'Release Bot' });
      if (kind === 'skill') expect(listAgentSkills).toHaveBeenLastCalledWith('pi', expect.objectContaining({ forceReload: true }));
      available = true;
      await expect(invoke('local-db:bots:update', { id: 'bot-1', ...patch([id]) })).resolves.toMatchObject({ currentVersion: 2 });
      available = false;
      resolveBotAgentKind.mockClear();
      await expect(invoke('local-db:bots:update', { id: 'bot-1', name: 'Saved name', ...patch([id]) })).resolves.toMatchObject({ name: 'Saved name' });
      await expect(invoke('local-db:bots:update', { id: 'bot-1', ...patch([]) })).resolves.toBeTruthy();
      expect(resolveBotAgentKind).not.toHaveBeenCalled();
    },
  );

  it.each(['skills', 'mcpServers', 'toolsets'] as const)('merges stale settings %s without losing concurrent joins or restoring external removals', async (field) => {
    const patch = (ids: string[]) => field === 'skills' ? { skills: ids } : { capabilities: { [field]: ids } };
    const selected = (profile: { skills: string[]; capabilities: { mcpServers: string[]; toolsets: string[] } }): string[] =>
      field === 'skills' ? profile.skills : profile.capabilities[field];
    await updateStoredBotProfile({ id: 'bot-1', ...patch(['external']) }, 1);
    const saved = await invoke('local-db:bots:update', {
      id: 'bot-1', ...patch(['local']), capabilityBaseline: { [field]: [] },
    });
    expect(selected(saved)).toEqual(['external', 'local']);
    expect(h.validateCapabilityAdditions).toHaveBeenLastCalledWith(expect.objectContaining({
      next: expect.objectContaining({ [field]: ['external', 'local'] }),
    }));
    expect(saved).not.toHaveProperty('capabilityBaseline');
    const trailing = await invoke('local-db:bots:update', {
      id: 'bot-1', ...patch([]), capabilityBaseline: { [field]: ['local'] },
    });
    expect(selected(trailing)).toEqual(['external']);
    await updateStoredBotProfile({ id: 'bot-1', ...patch([]) }, trailing.currentVersion);
    const afterRemoval = await invoke('local-db:bots:update', {
      id: 'bot-1', ...patch(['external', 'new-local']), capabilityBaseline: { [field]: ['external'] },
    });
    expect(selected(afterRemoval)).toEqual(['new-local']);
    const repeated = await invoke('local-db:bots:update', {
      id: 'bot-1', ...patch(['external', 'new-local']), capabilityBaseline: { [field]: ['external'] },
    });
    expect(selected(repeated)).toEqual(['new-local']);
    expect(repeated.currentVersion).toBe(afterRemoval.currentVersion);
  });

  it.each([null, [], { skills: [42] }, { toolsets: [] }])('rejects malformed or unmatched capability baselines: %j', async (capabilityBaseline) => {
    await expect(invoke('local-db:bots:update', { id: 'bot-1', skills: ['new'], capabilityBaseline }))
      .rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect(h.sqlite!.prepare('SELECT current_version FROM bot_profiles WHERE id = ?').pluck().get('bot-1')).toBe(1);
  });

  it('validates a settings grant against the model chain saved in the same update', async () => {
    const eventsConfig = { id: 'events', name: 'Events', transport: 'sse' as const, url: 'https://example.invalid/sse', headers: {} };
    h.customMcpConfigs.push(eventsConfig);
    await refreshCustomMcpProviders();
    const eventsProviderIndex = h.mcpProviders.findIndex((provider) => provider.name === eventsConfig.id);
    expect(eventsProviderIndex).toBeGreaterThanOrEqual(0);
    h.mcpProviders[eventsProviderIndex] = new CustomMcpProvider(eventsConfig, () => null);
    const chain: BotModelRoute[] = [{ harness: 'claude', model: 'claude-x', providerId: null, effort: '', fastMode: false }];
    await invoke('local-db:bots:update', { id: 'bot-1', capabilities: { modelChain: chain } });
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 2,
    });
    const apply = vi.fn();
    const reconcile = createBotModelRouteReconciler({ ownerEpoch: () => h.ownerScopeKey,
      read: async () => ({ chain, current: { agentKind: 'claude-code', model: 'claude-x', providerId: null, effort: null, fastMode: false }, hasRuntimeOverride: true }), apply });
    const resolveBotAgentKind = vi.fn(async (id: string, draft?: BotModelRoute[]) => (await reconcile.preview(id, draft))?.agentKind ?? null);
    const service = createBotCapabilityService({ ...capabilityDeps, resolveBotAgentKind });
    h.validateCapabilityAdditions.mockImplementation(service.validateAdditions);
    const next = [{ ...chain[0]!, harness: 'codex', model: 'codex-x' }];
    await expect(invoke('local-db:bots:update', { id: 'bot-1', capabilities: { modelChain: next, mcpServers: ['events'] } }))
      .rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(resolveBotAgentKind).toHaveBeenLastCalledWith(created.session.id, next);
    expect(h.sqlite!.prepare('SELECT current_version FROM bot_profiles WHERE id = ?').pluck().get('bot-1')).toBe(2);
    expect(apply).not.toHaveBeenCalled();
  });

  it.each(['owner', 'version'])('does not commit a validated settings grant after an in-flight %s change', async (change) => {
    await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 1,
    });
    const service = createBotCapabilityService({ ...capabilityDeps,
      listMcpServers: async (input) => {
        if (change === 'owner') h.ownerScopeKey = 'another-owner';
        else h.sqlite!.prepare('UPDATE bot_profiles SET current_version = current_version + 1 WHERE id = ?').run('bot-1');
        return capabilityDeps.listMcpServers(input);
      },
    });
    h.validateCapabilityAdditions.mockImplementation(service.validateAdditions);
    await expect(invoke('local-db:bots:update', { id: 'bot-1', capabilities: { mcpServers: ['shared-docs'] }, capabilityBaseline: { mcpServers: [] } })).rejects.toBeTruthy();
    expect(h.sqlite!.prepare('SELECT COUNT(*) FROM bot_profile_versions WHERE bot_id = ?').pluck().get('bot-1')).toBe(1);
  });

  it('applies a companion source change after the input waiting for its Codex account settles', async () => {
    const chain: BotModelRoute[] = [{ harness: 'claude', model: 'claude-x', providerId: null, effort: '', fastMode: false }];
    const current = { agentKind: 'codex' as const, model: 'codex-x', providerId: 'openai', effort: null, fastMode: false };
    const apply = vi.fn(async () => {});
    let awaiting = true;
    const applied = { get: vi.fn(async () => undefined), set: vi.fn(async () => {}) };
    const isAwaitingCodexAccount = vi.fn(() => awaiting);
    const reconcile = createBotModelRouteReconciler({
      ownerEpoch: () => h.ownerScopeKey, read: async () => ({ chain, current, hasRuntimeOverride: false }), apply, applied, isAwaitingCodexAccount,
    });
    reconcile.invalidate('waiting-companion');
    await reconcile('waiting-companion');
    expect(isAwaitingCodexAccount).toHaveBeenCalledWith('waiting-companion', current);
    expect(apply).not.toHaveBeenCalled();
    expect(applied.set).not.toHaveBeenCalled();
    awaiting = false;
    await reconcile('waiting-companion');
    expect(apply).toHaveBeenCalledExactlyOnceWith('waiting-companion', expect.objectContaining({ agentKind: 'claude-code' }), current);
    expect(applied.set).toHaveBeenCalledOnce();
  });

  it('validates model-side grants against the next configured route while the old turn is running', async () => {
    let chain: BotModelRoute[] = [{ harness: 'claude', model: 'claude-x', providerId: null, effort: '', fastMode: false }];
    const eventsConfig = { id: 'events', name: 'Events', transport: 'sse' as const, url: 'https://example.invalid/sse', headers: {} };
    h.customMcpConfigs.push(eventsConfig);
    await refreshCustomMcpProviders();
    const eventsProviderIndex = h.mcpProviders.findIndex((provider) => provider.name === eventsConfig.id);
    expect(eventsProviderIndex).toBeGreaterThanOrEqual(0);
    h.mcpProviders[eventsProviderIndex] = new CustomMcpProvider(eventsConfig, () => null);
    await invoke('local-db:bots:update', { id: 'bot-1', capabilities: { modelChain: chain } });
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 2,
    });
    const current = { agentKind: 'claude-code' as const, model: 'claude-x', providerId: null, effort: null, fastMode: false };
    const apply = vi.fn(async () => {});
    const reconcile = createBotModelRouteReconciler({
      ownerEpoch: () => h.ownerScopeKey,
      read: async () => ({ chain, current, hasRuntimeOverride: true }),
      apply,
    });
    await reconcile(created.session.id);
    const listAgentSkills = vi.fn(async (agentKind: AgentKind) => ({
      skills: [{ kind: 'agent-skill' as const, name: 'route-skill', source: 'user' as const, enabled: agentKind === 'claude-code' }],
    }));
    const toolsetAvailable = vi.fn((ctx: { agentKind: AgentKind }) => ctx.agentKind === 'claude-code');
    const service = createBotCapabilityService({
      ...capabilityDeps,
      getMaker: () => ({ getSession: () => current, listAgentSkills }),
      isBotToolsetAvailable: toolsetAvailable,
      resolveBotAgentKind: async (id) => (await reconcile.preview(id))?.agentKind ?? null,
    });
    const input = { callerSessionId: created.session.id, kind: 'mcp' as const, id: 'events' };
    await expect(service.list(input)).resolves.toMatchObject({ capabilities: expect.arrayContaining([
      expect.objectContaining({ id: 'events', available: true }),
    ]) });
    chain = [{ ...chain[0]!, harness: 'codex', model: 'codex-x' }];
    await invoke('local-db:bots:update', { id: 'bot-1', capabilities: { modelChain: chain } });
    for (const [kind, id] of [['mcp', 'events'], ['skill', 'route-skill'], ['toolset', 'calendar']] as const) {
      await expect(service.list({ ...input, kind })).resolves.toMatchObject({
        capabilities: expect.arrayContaining([expect.objectContaining({ id, available: false })]),
      });
      await expect(service.select({ ...input, kind, id, joined: true })).resolves.toMatchObject({ ok: false, errorCode: 'CAPABILITY_UNAVAILABLE' });
    }
    expect(listAgentSkills).toHaveBeenLastCalledWith('codex', expect.anything());
    expect(toolsetAvailable).toHaveBeenLastCalledWith(expect.objectContaining({ agentKind: 'codex' }));
    expect(apply).not.toHaveBeenCalled();
    expect(h.sqlite!.prepare('SELECT current_version FROM bot_profiles WHERE id = ?').pluck().get('bot-1')).toBe(3);
    await reconcile(created.session.id);
    expect(apply).toHaveBeenCalledWith(created.session.id, expect.objectContaining({ agentKind: 'codex' }), current);
  });

  it.each(['missing', 'error', 'owner-change'])('does not use the current route when next-turn preview fails: %s', async (reason) => {
    await invoke('local-db:bots:update', { id: 'bot-1', capabilities: { mcpServers: ['shared-docs'], mcpMode: 'allowlist' } });
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 2,
    });
    const listMcpServers = vi.fn(capabilityDeps.listMcpServers);
    const resolveBotAgentKind = vi.fn(async (): Promise<AgentKind | null> => {
      if (reason === 'error') throw new Error('preview failed');
      if (reason === 'owner-change') { h.ownerScopeKey = 'owner-b'; return 'claude-code'; }
      return null;
    });
    const service = createBotCapabilityService({ ...capabilityDeps, listMcpServers, resolveBotAgentKind });
    const input = { callerSessionId: created.session.id, kind: 'mcp' as const, id: 'shared-docs' };
    await expect(service.select({ ...input, joined: true })).resolves.toMatchObject({ ok: false, errorCode: 'CAPABILITY_SELECTION_FAILED' });
    expect(listMcpServers).not.toHaveBeenCalled();
    expect(h.sqlite!.prepare('SELECT current_version FROM bot_profiles WHERE id = ?').pluck().get('bot-1')).toBe(2);
    h.ownerScopeKey = 'owner-a:1';
    resolveBotAgentKind.mockClear();
    await expect(service.select({ ...input, joined: false })).resolves.toMatchObject({ ok: true });
    expect(resolveBotAgentKind).not.toHaveBeenCalled();
  });

  it.each(['cindy_helper', '__proto__', 'constructor', 'bad_header'])('rejects MCP %s quarantined by the actual registry while keeping its saved reference removable', async (id) => {
    h.customMcpConfigs.push({
      id, name: 'Legacy MCP', transport: 'http', url: 'https://example.invalid/legacy',
      headers: id === 'bad_header' ? { 'X-Name': '中文' } : {},
    });
    await refreshCustomMcpProviders();
    expect(h.mcpProviders.filter((provider) => provider instanceof CustomMcpProvider).map((provider) => provider.name)).toEqual(['shared-docs']);
    await invoke('local-db:bots:update', {
      id: 'bot-1', capabilities: { mcpServers: [id], mcpMode: 'allowlist' },
    });
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 2,
    });
    const input = { callerSessionId: created.session.id, kind: 'mcp' as const };
    const discovered = await findBotCapabilities(input);
    expect(discovered).toMatchObject({
      ok: true, capabilities: expect.arrayContaining([
        { id, name: 'Legacy MCP', description: 'http', available: false, joined: true },
        { id: 'shared-docs', name: 'Shared Docs', description: 'http', available: true, joined: false },
      ]),
    });
    expect(JSON.stringify(discovered)).not.toMatch(/FAKE_SECRET|example.invalid|Authorization/);
    await expect(selectBotCapability({ ...input, id, joined: true })).resolves.toMatchObject({ ok: false, errorCode: 'CAPABILITY_UNAVAILABLE' });
    expect(h.sqlite!.prepare('SELECT current_version FROM bot_profiles WHERE id = ?').pluck().get('bot-1')).toBe(2);
    await expect(selectBotCapability({ ...input, id, joined: false })).resolves.toMatchObject({ ok: true, joined: false });
    await expect(selectBotCapability({ ...input, id: 'shared-docs', joined: true })).resolves.toMatchObject({ ok: true, joined: true });
  });

  it.each([
    { id: 'pi-sse', transport: 'sse' as const, url: 'https://example.invalid/mcp' },
    { id: 'pi-public-http', transport: 'http' as const, url: 'http://example.invalid/mcp' },
  ])('exposes $id through the MCP Apps facade on Pi', async (config) => {
    h.customMcpConfigs.push({ ...config, name: config.id, headers: {} });
    await refreshCustomMcpProviders();
    await invoke('local-db:bots:update', {
      id: 'bot-1', capabilities: { mcpServers: [config.id], mcpMode: 'allowlist' },
    });
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 2,
    });
    expect(created.session.agentKind).toBe('pi');
    const input = { callerSessionId: created.session.id, kind: 'mcp' as const, id: config.id };
    await expect(findBotCapabilities(input)).resolves.toMatchObject({
      capabilities: expect.arrayContaining([{ id: config.id, name: config.id,
        description: config.transport, available: true, joined: true }]),
    });
    await expect(selectBotCapability({ ...input, joined: true })).resolves.toMatchObject({ ok: true, joined: true });
    await expect(selectBotCapability({ ...input, joined: false })).resolves.toMatchObject({ ok: true, joined: false });
  });

  it('revalidates saved MCP transports on fallback and restores them when switching back', async () => {
    const configs = [
      { id: 'https', transport: 'http' as const, url: 'https://example.invalid/mcp' },
      { id: 'sse', transport: 'sse' as const, url: 'https://example.invalid/sse' },
      { id: 'public-http', transport: 'http' as const, url: 'http://example.invalid/mcp' },
      { id: 'local-http', transport: 'http' as const, url: 'http://localhost:4321/mcp' },
    ].map((config) => ({ ...config, name: config.id, headers: { Authorization: 'FAKE_SECRET' }, updatedAt: 1 }));
    const configured = configs.map((config) => config.id);
    const providers = configs.map((config) => new CustomMcpProvider(config, () => 'FAKE_TOKEN'));
    await invoke('local-db:bots:update', {
      id: 'bot-1', capabilities: { mcpServers: configured, mcpMode: 'allowlist' },
    });
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 2,
    });
    for (const agentKind of ['claude-code', 'codex', 'pi', 'claude-code'] as const) {
      const opts: MakerSessionCreateOpts = {
        id: created.session.id, agentKind, workingDir: created.session.workingDir,
        workspaceKind: 'dialogue', model: 'test-model', permissionMode: 'auto',
      };
      const snapshot = await hydrateBotProfileRuntime(opts, {
        listMcpServers: async ({ agentKind: actualRoute, remoteHostId }) => {
          const catalog = buildBotMcpCatalog({
            agentKind: requireBuiltinAgentKind(actualRoute, 'teammate tools'), remoteHostId, providers, builtinNames: [], customServers: configs,
          });
          expect(JSON.stringify(catalog)).not.toMatch(/FAKE_SECRET|FAKE_TOKEN|example.invalid|Authorization/);
          return catalog;
        },
      });
      expect(snapshot).toMatchObject({
        configuredMcpServers: configured,
        resolvedMcpServers: agentKind === 'pi' ? ['https', 'local-http']
          : agentKind === 'codex' ? ['https', 'public-http', 'local-http'] : configured,
        unavailableMcpServers: agentKind === 'pi' ? ['sse', 'public-http']
          : agentKind === 'codex' ? ['sse'] : [],
      });
      expect(opts.botRuntimeProfile?.mcpPolicy.catalog).toContainEqual(expect.objectContaining({
        name: 'sse', available: agentKind === 'claude-code',
      }));
    }
  });

  it('lists and selects native Apps once despite a retained custom collision', async () => {
    h.customMcpConfigs.push({ id: 'codex_apps', name: 'Legacy custom Apps', transport: 'http',
      url: 'https://example.invalid/legacy', headers: {} });
    await refreshCustomMcpProviders();
    await invoke('local-db:bots:update', {
      id: 'bot-1', capabilities: { mcpServers: [], mcpMode: 'allowlist' },
    });
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 2,
    });
    const service = createBotCapabilityService({ ...capabilityDeps, resolveBotAgentKind: async () => 'codex' });
    h.validateCapabilityAdditions.mockImplementation(service.validateAdditions);
    const input = { callerSessionId: created.session.id, kind: 'mcp' as const, id: 'codex_apps' };
    const result = await service.list(input);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    expect(result.capabilities.filter((entry) => entry.id === 'codex_apps')).toEqual([
      expect.objectContaining({ name: 'codex_apps', available: true, joined: false }),
    ]);
    await expect(service.select({ ...input, joined: true })).resolves.toMatchObject({ ok: true });
    await expect(service.select({ ...input, joined: false })).resolves.toMatchObject({ ok: true });
    expect(h.mcpProviders.some((provider) => provider.name === 'codex_apps')).toBe(false);
    expect(h.customMcpConfigs.some((entry) => entry.id === 'codex_apps')).toBe(true);
  });

  it('rejects unforwarded custom MCPs on SSH Codex while preserving saved references and supported routes', async () => {
    await invoke('local-db:bots:update', {
      id: 'bot-1', capabilities: { mcpServers: ['shared-docs'], mcpMode: 'allowlist' },
    });
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 2,
    });
    h.sqlite!.prepare('UPDATE sessions SET remote_host_id = ? WHERE id = ?').run('ssh-host', created.session.id);
    const input = { callerSessionId: created.session.id, kind: 'mcp' as const, id: 'shared-docs' };
    for (const agentKind of ['codex', 'claude-code', 'pi'] as const) {
      const service = createBotCapabilityService({ ...capabilityDeps, resolveBotAgentKind: async () => agentKind });
      await expect(service.list(input)).resolves.toMatchObject({
        capabilities: [
          expect.objectContaining({ id: 'shared-docs', joined: true, available: agentKind !== 'codex' }),
          ...(agentKind === 'codex' ? [expect.objectContaining({ id: 'codex_apps', joined: false, available: false })] : []),
        ],
      });
      const opts: MakerSessionCreateOpts = {
        id: created.session.id, agentKind, workingDir: '/srv/bot', remoteHostId: 'ssh-host',
        workspaceKind: 'project', model: 'test-model', permissionMode: 'auto',
      };
      const snapshot = await hydrateBotProfileRuntime(opts, { listMcpServers: capabilityDeps.listMcpServers });
      expect(snapshot).toMatchObject({
        configuredMcpServers: ['shared-docs'],
        resolvedMcpServers: agentKind === 'codex' ? [] : ['shared-docs'],
        unavailableMcpServers: agentKind === 'codex' ? ['shared-docs'] : [],
      });
    }
    const service = createBotCapabilityService({ ...capabilityDeps, resolveBotAgentKind: async () => 'codex' });
    h.validateCapabilityAdditions.mockImplementation(service.validateAdditions);
    await expect(service.select({ ...input, id: 'codex_apps', joined: true }))
      .resolves.toMatchObject({ ok: false, errorCode: 'CAPABILITY_UNAVAILABLE' });
    await expect(service.select({ ...input, joined: false })).resolves.toMatchObject({ ok: true, joined: false });
    await expect(service.select({ ...input, joined: true })).resolves.toMatchObject({ ok: false, errorCode: 'CAPABILITY_UNAVAILABLE' });
    await expect(invoke('local-db:bots:update', { id: 'bot-1', capabilities: { mcpServers: ['shared-docs'] } }))
      .rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    h.sqlite!.prepare('UPDATE sessions SET remote_host_id = NULL WHERE id = ?').run(created.session.id);
    await expect(service.select({ ...input, joined: true })).resolves.toMatchObject({ ok: true, joined: true });
  });

  it('rejects desktop-loopback custom MCPs on SSH Pi while keeping public HTTPS', async () => {
    h.customMcpConfigs.push({
      id: 'local-http', name: 'Local HTTP', transport: 'http',
      url: 'http://127.0.0.1:4321/mcp', headers: {},
    });
    h.mcpProviders.push(new CustomMcpProvider(h.customMcpConfigs[1]!, () => null));
    await invoke('local-db:bots:update', {
      id: 'bot-1', capabilities: { mcpServers: ['shared-docs', 'local-http'], mcpMode: 'allowlist' },
    });
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 2,
    });
    h.sqlite!.prepare('UPDATE sessions SET remote_host_id = ? WHERE id = ?').run('ssh-host', created.session.id);
    const service = createBotCapabilityService({ ...capabilityDeps, resolveBotAgentKind: async () => 'pi' });
    const input = { callerSessionId: created.session.id, kind: 'mcp' as const };
    await expect(service.list(input)).resolves.toMatchObject({
      capabilities: expect.arrayContaining([
        expect.objectContaining({ id: 'shared-docs', joined: true, available: true }),
        expect.objectContaining({ id: 'local-http', joined: true, available: false }),
      ]),
    });
    const snapshot = await hydrateBotProfileRuntime({
      id: created.session.id, agentKind: 'pi', workingDir: '/srv/bot', remoteHostId: 'ssh-host',
      workspaceKind: 'project', model: 'test-model', permissionMode: 'auto',
    }, { listMcpServers: capabilityDeps.listMcpServers });
    expect(snapshot).toMatchObject({
      configuredMcpServers: ['shared-docs', 'local-http'],
      resolvedMcpServers: ['shared-docs'],
      unavailableMcpServers: ['local-http'],
    });
    await expect(service.select({ ...input, id: 'local-http', joined: true }))
      .resolves.toMatchObject({ ok: false, errorCode: 'CAPABILITY_UNAVAILABLE' });
    await expect(service.select({ ...input, id: 'local-http', joined: false }))
      .resolves.toMatchObject({ ok: true, joined: false });
  });

  it.each(['calendar'])('rejects gated %s despite registry enablement and keeps joined references removable', async (id) => {
    const created = await invoke('local-db:bots:create-canonical-session', { botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 1 });
    const input = { callerSessionId: created.session.id, kind: 'toolset' as const, id };
    await expect(findBotCapabilities(input)).resolves.toMatchObject({
      ok: true, capabilities: expect.arrayContaining([{ id, name: id, description: id, available: false, joined: false }]),
    });
    await expect(selectBotCapability({ ...input, joined: true })).resolves.toMatchObject({ ok: false, errorCode: 'CAPABILITY_UNAVAILABLE' });
    h.toolsetsAvailable = true;
    await expect(selectBotCapability({ ...input, joined: true })).resolves.toMatchObject({ ok: true });
    h.toolsetsAvailable = false;
    await expect(selectBotCapability({ ...input, joined: false })).resolves.toMatchObject({ ok: true, joined: false });
  });

  it.each([false, true])('keeps fixed toolsets out of selection even with saved references: %s', async (savedReferences) => {
    await invoke('local-db:bots:update', {
      id: 'bot-1',
      capabilities: { toolsets: savedReferences ? ['memory', 'xdt_helper', 'retired-toolset'] : [] },
    });
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 2,
    });
    const input = { callerSessionId: created.session.id, kind: 'toolset' as const };
    h.toolsetsAvailable = true;
    const discovered = await findBotCapabilities(input);
    expect(discovered.ok).toBe(true);
    if (!discovered.ok) throw new Error(discovered.message);
    for (const id of ['memory', 'xdt_helper']) {
      expect(discovered.capabilities.some((item) => item.id === id)).toBe(false);
      for (const joined of [true, false]) {
        await expect(selectBotCapability({ ...input, id, joined })).resolves.toMatchObject({
          ok: false, errorCode: 'CAPABILITY_NOT_SELECTABLE',
        });
      }
    }
    expect(h.sqlite!.prepare('SELECT current_version FROM bot_profiles WHERE id = ?').pluck().get('bot-1')).toBe(2);
    if (savedReferences) {
      expect(discovered.capabilities).toContainEqual({
        id: 'retired-toolset', name: 'retired-toolset', description: '', available: false, joined: true,
      });
      await expect(selectBotCapability({ ...input, id: 'retired-toolset', joined: false })).resolves.toMatchObject({ ok: true });
    }
  });

  it('refuses absent capabilities and callers without an active canonical Bot', async () => {
    const created = await invoke('local-db:bots:create-canonical-session', { botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 1 });
    await expect(selectBotCapability({ callerSessionId: created.session.id, kind: 'mcp', id: 'missing', joined: true })).resolves.toMatchObject({ ok: false, errorCode: 'CAPABILITY_UNAVAILABLE' });
    await expect(selectBotCapability({ callerSessionId: 'unknown', kind: 'mcp', id: 'shared-docs', joined: true })).resolves.toMatchObject({ ok: false });
    h.sqlite!.prepare("UPDATE bot_profiles SET status = 'paused' WHERE id = 'bot-1'").run();
    await expect(selectBotCapability({ callerSessionId: created.session.id, kind: 'mcp', id: 'shared-docs', joined: true })).resolves.toMatchObject({ ok: false });
  });

  it('allows trusted settings to add capabilities while the Bot is paused', async () => {
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 1,
    });
    const current = { agentKind: 'pi' as const, model: 'grok-4.5', providerId: null, effort: null, fastMode: false };
    const chain: BotModelRoute[] = [{ harness: 'pi', model: 'grok-4.5', providerId: null, effort: '', fastMode: false }];
    const profileStatus = () => h.sqlite!.prepare("SELECT status FROM bot_profiles WHERE id = 'bot-1'").pluck().get() as string;
    const apply = vi.fn();
    const reconcile = createBotModelRouteReconciler({
      ownerEpoch: () => h.ownerScopeKey,
      read: async (_id, purpose) => {
        const status = profileStatus();
        if (purpose === 'preview') {
          return ['active', 'paused'].includes(status) ? { chain, current, hasRuntimeOverride: false } : null;
        }
        return status === 'active' ? { chain, current, hasRuntimeOverride: false } : null;
      },
      apply,
    });
    const service = createBotCapabilityService({
      ...capabilityDeps,
      resolveBotAgentKind: async (id, draft) => (await reconcile.preview(id, draft))?.agentKind ?? null,
    });
    h.validateCapabilityAdditions.mockImplementation(service.validateAdditions);
    h.sqlite!.prepare("UPDATE bot_profiles SET status = 'paused' WHERE id = 'bot-1'").run();
    await expect(selectBotCapability({
      callerSessionId: created.session.id, kind: 'mcp', id: 'shared-docs', joined: true,
    })).resolves.toMatchObject({ ok: false });
    await expect(findBotCapabilities({ callerSessionId: created.session.id, kind: 'mcp' }))
      .resolves.toMatchObject({ ok: false });
    await expect(invoke('local-db:bots:update', {
      id: 'bot-1', capabilities: { mcpServers: ['shared-docs'] },
    })).resolves.toMatchObject({ currentVersion: 2 });
    expect(await reconcile.preview(created.session.id)).toMatchObject({ agentKind: 'pi' });
    await reconcile(created.session.id);
    expect(apply).not.toHaveBeenCalled();
  });

  it.each([['browser', 'cindy_browser'], ['scheduler', 'cindy_scheduler']])('mounts the selected %s toolset into the actual MCP policy', async (toolset, server) => {
    await invoke('local-db:bots:update', { id: 'bot-1', capabilities: { toolsets: [toolset], toolsetMode: 'allowlist' } });
    const created = await invoke('local-db:bots:create-canonical-session', { botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 2 });
    const opts: MakerSessionCreateOpts = { id: created.session.id, agentKind: 'codex', workingDir: created.session.workingDir, workspaceKind: 'dialogue', model: 'test-model', permissionMode: 'auto' };
    await hydrateBotProfileRuntime(opts, {
      listMcpServers: async () => [{ name: server, source: 'builtin', available: true }],
      listToolsets: async () => [{ id: toolset, name: toolset, essential: toolset === 'scheduler', available: true }],
    });
    expect(opts.botRuntimeProfile?.mcpPolicy.configured).toContain(server);
  });

  it('mounts the baseline scheduler MCP for a local Bot without the toolset being selected', async () => {
    const created = await invoke('local-db:bots:create-canonical-session', { botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 1 });
    const opts: MakerSessionCreateOpts = { id: created.session.id, agentKind: 'claude-code', workingDir: created.session.workingDir, workspaceKind: 'dialogue', model: 'test-model', permissionMode: 'auto' };
    await hydrateBotProfileRuntime(opts, {
      listMcpServers: async () => [{ name: 'cindy_scheduler', source: 'builtin', available: true }],
      listToolsets: async () => [{ id: 'scheduler', name: 'Scheduler', essential: true, available: true }],
    });
    expect(opts.botRuntimeProfile?.mcpPolicy.configured).toContain('cindy_scheduler');
    expect(opts.botProfileContextPrompt).toContain('你能建普通自动化');
    expect(opts.botProfileContextPrompt).toContain('你能看、能管用户的任务');
  });

  it('refreshes canonical MCP generations and Toolset versions in place', async () => {
    await invoke('local-db:bots:update', {
      id: 'bot-1',
      capabilities: {
        mcpServers: ['docs'],
        mcpMode: 'allowlist',
        toolsets: ['calendar'],
        toolsetMode: 'allowlist',
      },
    });
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1',
      expectedCanonicalSessionId: null,
      expectedProfileVersion: 2,
    });
    const makeOpts = (): MakerSessionCreateOpts => ({
      id: created.session.id,
      agentKind: 'codex',
      workingDir: created.session.workingDir,
      workspaceKind: 'dialogue',
      model: 'gpt-5.4',
      permissionMode: 'ask',
    });
    const hydrate = (mcpGeneration: string, toolsetVersion: string) =>
      hydrateBotProfileRuntime(makeOpts(), {
        listMcpServers: async () => [{
          name: 'docs',
          source: 'custom',
          available: true,
          generation: mcpGeneration,
        }],
        listToolsets: async () => [{
          id: 'calendar',
          name: 'Calendar',
          available: true,
          version: toolsetVersion,
        }],
      });

    const first = await hydrate('http:1000', '1.0.0');
    await markBotProfileRuntimeApplied(first!);
    await expect(hydrate('http:1000', '1.0.0')).resolves.toMatchObject({
      resolvedMcpServers: ['docs'],
      resolvedToolsets: ['calendar'],
      runtimeEpochChanged: false,
    });
    await expect(hydrate('http:1001', '1.0.0')).resolves.toMatchObject({
      sessionId: created.session.id,
      resolvedMcpServers: ['docs'],
      runtimeEpochChanged: true,
    });
    await expect(hydrate('http:1000', '2.0.0')).resolves.toMatchObject({
      sessionId: created.session.id,
      resolvedToolsets: ['calendar'],
      runtimeEpochChanged: true,
    });
  });

  it('preflights a frozen resource bundle without creating a runtime snapshot', async () => {
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1',
      expectedCanonicalSessionId: null,
      expectedProfileVersion: 1,
    });
    const opts: MakerSessionCreateOpts = {
      id: created.session.id,
      agentKind: 'codex',
      workingDir: created.session.workingDir,
      workspaceKind: 'dialogue',
      model: 'gpt-5.4',
      permissionMode: 'ask',
    };

    await hydrateBotProfileRuntime(opts, {}, { persistSnapshot: false });

    const snapshots = h.sqlite!
      .prepare('SELECT id FROM bot_runtime_snapshots WHERE session_id = ?')
      .all(created.session.id);
    expect(snapshots).toEqual([]);
  });

  it('marks startup failure without persisting the raw error message', async () => {
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1',
      expectedCanonicalSessionId: null,
      expectedProfileVersion: 1,
    });
    const snapshot = await hydrateBotProfileRuntime({
      id: created.session.id,
      agentKind: 'pi',
      workingDir: created.session.workingDir,
      workspaceKind: 'dialogue',
      model: 'grok-4.5',
      permissionMode: 'bypassPermissions',
    });
    const startupError = Object.assign(new Error('private prompt contents'), {
      code: 'SPAWN_FAILED',
    });

    await expect(
      markBotProfileRuntimeFailed(snapshot!, {
        stage: 'agent-start',
        error: startupError,
      }),
    ).resolves.toBe(true);
    const row = h
      .sqlite!.prepare(
        'SELECT status, applied_at AS appliedAt, failed_at AS failedAt, failure_json AS failureJson FROM bot_runtime_snapshots WHERE id = ?',
      )
      .get(snapshot!.snapshotId) as {
      status: string;
      appliedAt: number | null;
      failedAt: number | null;
      failureJson: string;
    };
    expect(row).toMatchObject({ status: 'failed', appliedAt: null });
    expect(row.failedAt).toEqual(expect.any(Number));
    expect(JSON.parse(row.failureJson)).toEqual({
      stage: 'agent-start',
      errorName: 'Error',
      errorCode: 'SPAWN_FAILED',
    });
    expect(row.failureJson).not.toContain('private prompt contents');
  });

  it('projects a user-actionable runtime failure onto the Bot Profile', async () => {
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1',
      expectedCanonicalSessionId: null,
      expectedProfileVersion: 1,
    });
    const snapshot = await hydrateBotProfileRuntime({
      id: created.session.id,
      agentKind: 'pi',
      workingDir: created.session.workingDir,
      workspaceKind: 'dialogue',
      model: 'grok-4.5',
      permissionMode: 'bypassPermissions',
    });

    await expect(markBotProfileRuntimeFailed(snapshot!, {
      stage: 'agent-start',
      error: new Error('Error code: 403 - invalid API key'),
    })).resolves.toBe(true);
    expect(
      h.sqlite!.prepare('SELECT attention_reason AS reason, attention_at AS at FROM bot_profiles WHERE id = ?')
        .get('bot-1'),
    ).toEqual({ reason: 'provider_auth_or_access', at: expect.any(Number) });
  });

  it('advances only the canonical link and adopts the new ProfileVersion without replacing the Chat', async () => {
    await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1',
      expectedCanonicalSessionId: null,
      expectedProfileVersion: 1,
    });
    const initialSnapshot = await hydrateBotProfileRuntime({
      id: 'session-1',
      agentKind: 'pi',
      workingDir: join(h.userDataDir, 'session-1'),
      workspaceKind: 'dialogue',
      model: 'grok-4.5',
      permissionMode: 'bypassPermissions',
    });
    await markBotProfileRuntimeApplied(initialSnapshot!);
    await invoke('local-db:bots:update', {
      id: 'bot-1',
      identitySource: 'You are the version two identity.',
      capabilities: { memory: false },
    });
    const resumedOpts: MakerSessionCreateOpts = {
      id: 'session-1',
      agentKind: 'pi' as const,
      workingDir: join(h.userDataDir, 'session-1'),
      workspaceKind: 'dialogue' as const,
      model: 'grok-4.5',
      permissionMode: 'bypassPermissions' as const,
      resumeSessionId: '/tmp/pi-session.jsonl',
    };

    expect(
      h.sqlite!
        .prepare("SELECT profile_version FROM bot_session_links WHERE bot_id = 'bot-1' AND role = 'canonical'")
        .pluck()
        .get(),
    ).toBe(2);
    const resumedSnapshot = await hydrateBotProfileRuntime(resumedOpts);
    expect(resumedSnapshot?.sessionId).toBe('session-1');
    expect(resumedSnapshot?.profileVersion).toBe(2);
    expect(resumedSnapshot?.runtimeEpochChanged).toBe(true);
    expect(resumedOpts.botProfilePrompt).toBe('You are the version two identity.');
    expect(resumedOpts.makerMemoryEnabled).toBe(false);
    expect(h.requestRuntimeRefresh).toHaveBeenCalledWith('session-1', 'profile');
  });

  it('persists a default SOUL in the first ProfileVersion', () => {
    const identity = h
      .sqlite!.prepare(
        'SELECT identity_source FROM bot_profile_versions WHERE bot_id = ? AND version = 1',
      )
      .pluck()
      .get('bot-1');

    expect(identity).toContain('You are Release Bot');
    expect(identity).toContain('intelligent AI assistant running as a Cindy Bot');
  });

  it.each([
    { identitySource: undefined, description: '负责财务分析，使用用户提供的数据，不编造账目。' },
    { identitySource: '   ', description: '负责财务分析，使用用户提供的数据，不编造账目。' },
    { identitySource: undefined, description: '财'.repeat(12000) },
    { identitySource: '只使用用户明确指定的独立身份。', description: '列表中的简短介绍' },
  ])('preserves description-only roles through creation and runtime (identity=$identitySource)', async ({ identitySource, description }) => {
    const created = await invoke('local-db:bots:create', {
      id: 'finance-role', name: 'Finance', avatar: '🤖', description, identitySource,
    });
    const expected = identitySource?.trim() || description;
    expect(created.identitySource).toBe(expected);
    const home = join(h.userDataDir, createHash('sha256').update(h.ownerScopeKey).digest('hex'), 'bots', created.id);
    expect(readFileSync(join(home, 'SOUL.md'), 'utf8').trim()).toBe(expected);
    const canonical = await invoke('local-db:bots:create-canonical-session', {
      botId: created.id, expectedCanonicalSessionId: null, expectedProfileVersion: 1,
    });
    const opts: MakerSessionCreateOpts = {
      id: canonical.session.id, agentKind: 'pi', workingDir: canonical.session.workingDir,
      workspaceKind: 'dialogue', model: canonical.session.model, permissionMode: 'ask',
    };
    await hydrateBotProfileRuntime(opts, {}, { persistSnapshot: false });
    expect(opts.botProfilePrompt).toBe(expected);
    const copy = await invoke('local-db:bots:create', {
      id: 'finance-role-copy', name: 'Finance copy', avatar: '🤖', description,
      identitySource: created.identitySource,
    });
    expect(copy.identitySource).toBe(expected);
  });

  it('uses the current description when an identity is explicitly cleared', async () => {
    const description = '负责核对财务数据和解释预算差异。';
    const updated = await invoke('local-db:bots:update', {
      id: 'bot-1', description, identitySource: '   ',
    });
    expect(updated.identitySource).toBe(description);
  });

  it('restores the persisted default SOUL when an identity is explicitly cleared', async () => {
    await invoke('local-db:bots:update', {
      id: 'bot-1',
      name: 'Renamed Bot',
      identitySource: '   ',
    });

    const row = h
      .sqlite!.prepare(
        'SELECT version, identity_source AS identitySource FROM bot_profile_versions WHERE bot_id = ? ORDER BY version DESC LIMIT 1',
      )
      .get('bot-1') as { version: number; identitySource: string };
    expect(row.version).toBe(2);
    expect(row.identitySource).toContain('You are Renamed Bot');
  });

  describe('Buddy rename default SOUL', () => {
    const home = (botId: string) =>
      join(h.userDataDir, createHash('sha256').update(h.ownerScopeKey).digest('hex'), 'bots', botId);
    const soul = (botId: string) => readFileSync(join(home(botId), 'SOUL.md'), 'utf8');
    const latestIdentity = (botId: string) =>
      (
        h.sqlite!.prepare(
          'SELECT identity_source AS identitySource FROM bot_profile_versions WHERE bot_id = ? ORDER BY version DESC LIMIT 1',
        ).get(botId) as { identitySource: string }
      ).identitySource;
    const createDefaultBuddy = async (botId: string, extra: Record<string, unknown> = {}) =>
      invoke('local-db:bots:create', {
        id: botId,
        name: 'OldName',
        avatar: '🤖',
        capabilities: { harness: 'pi', model: 'grok-4.5', permissions: 'trusted' },
        ...extra,
      });
    const runtimeIdentity = async (botId: string, expectedProfileVersion: number) => {
      const canonical = await invoke('local-db:bots:create-canonical-session', {
        botId,
        expectedCanonicalSessionId: null,
        expectedProfileVersion,
      });
      const opts: MakerSessionCreateOpts = {
        id: canonical.session.id,
        agentKind: 'pi',
        workingDir: canonical.session.workingDir,
        workspaceKind: 'dialogue',
        model: canonical.session.model,
        permissionMode: 'ask',
      };
      await hydrateBotProfileRuntime(opts, {}, { persistSnapshot: false });
      return opts;
    };

    it('rebuilds a generated default SOUL on a plain rename across the version, file, and runtime', async () => {
      const created = await createDefaultBuddy('rename-only');
      const expected = buildDefaultBotIdentity('NewName');
      expect(latestIdentity(created.id)).toBe(buildDefaultBotIdentity('OldName'));

      const updated = await invoke('local-db:bots:update', { id: created.id, name: 'NewName' });

      expect(updated.identitySource).toBe(expected);
      expect(latestIdentity(created.id)).toBe(expected);
      expect(soul(created.id)).toBe(expected);
      const opts = await runtimeIdentity(created.id, updated.currentVersion);
      expect(opts.botProfilePrompt).toBe(expected);
      expect(opts.botProfilePrompt).not.toContain('OldName');
      expect(opts.botProfileContextPrompt).toContain('Active Cindy Bot profile: NewName.');
      expect(opts.botProfileContextPrompt).not.toContain('Active Cindy Bot profile: OldName.');
    });

    it('uses the new description when a generated default SOUL is renamed and described', async () => {
      const created = await createDefaultBuddy('rename-description');
      const description = 'Supports Buddy A with concise summaries.';

      const updated = await invoke('local-db:bots:update', {
        id: created.id,
        name: 'NewName',
        description,
      });

      expect(updated.identitySource).toBe(description);
      expect(latestIdentity(created.id)).toBe(description);
      expect(soul(created.id)).toBe(description);
    });

    it('does not rebuild a user-authored identity on rename', async () => {
      const custom = 'User-authored SOUL for Buddy A.';
      const created = await createDefaultBuddy('custom-identity', { identitySource: custom });

      await invoke('local-db:bots:update', { id: created.id, name: 'NewName' });

      expect(latestIdentity(created.id)).toBe(custom);
      expect(soul(created.id)).toBe(custom);
    });

    it('does not overwrite a hand-edited SOUL.md on rename', async () => {
      const created = await createDefaultBuddy('hand-edited-soul');
      const handEdited = 'User-authored SOUL for Buddy A.\n';
      writeFileSync(join(home(created.id), 'SOUL.md'), handEdited);

      await invoke('local-db:bots:update', { id: created.id, name: 'NewName' });

      expect(soul(created.id)).toBe(handEdited);
      expect(latestIdentity(created.id)).toBe(buildDefaultBotIdentity('OldName'));
    });

    it('keeps folder reconciliation from writing the old name back', async () => {
      const created = await createDefaultBuddy('folder-sync');
      const expected = buildDefaultBotIdentity('NewName');
      const updated = await invoke('local-db:bots:update', { id: created.id, name: 'NewName' });

      expect(await reconcileBotProfileFolder(created.id)).toBeNull();
      expect(
        h.sqlite!.prepare('SELECT current_version FROM bot_profiles WHERE id = ?').pluck().get(created.id),
      ).toBe(updated.currentVersion);
      expect(latestIdentity(created.id)).toBe(expected);
      expect(soul(created.id)).toBe(expected);
    });

    it('keeps a restored profile usable without Home I/O and still fences an owner change', async () => {
      const id = 'unwritable-restored-home';
      const dir = home(id);
      mkdirSync(join(dir, '..'), { recursive: true });
      writeFileSync(dir, 'a fixture file prevents creating a directory here');
      const restored = await createBotProfile({ id, name: 'Restored fixture', identitySource: 'Cloud identity' },
        { assertCurrent: () => {} });
      expect(restored.identitySource).toBe('Cloud identity');
      expect(await reconcileBotProfileFolder(id)).toBeNull();
      expect(latestIdentity(id)).toBe('Cloud identity');
      h.ownerBoundaryPending = true;
      try {
        await expect(reconcileBotProfileFolder(id)).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
        await expect(createBotProfile({ id: 'switching-profile', name: 'Switching fixture' }))
          .rejects.toMatchObject({ code: 'PRECONDITION_FAILED', message: expect.stringContaining('账号正在切换，请稍后重试') });
      } finally {
        h.ownerBoundaryPending = false;
      }
    });

    it('rebuilds the generated default SOUL on consecutive renames', async () => {
      const created = await createDefaultBuddy('multiple-renames');
      await invoke('local-db:bots:update', { id: created.id, name: 'NewName' });

      const updated = await invoke('local-db:bots:update', { id: created.id, name: 'Buddy A' });
      const expected = buildDefaultBotIdentity('Buddy A');

      expect(updated.identitySource).toBe(expected);
      expect(latestIdentity(created.id)).toBe(expected);
      expect(soul(created.id)).toBe(expected);
      expect(updated.identitySource).not.toContain('OldName');
      expect(updated.identitySource).not.toContain('NewName');
    });

    it('migrates a hand-edited legacy Home before deciding to rebuild the default SOUL', async () => {
      const created = await createDefaultBuddy('legacy-home-hand-edit');
      const handEdited = 'User-authored SOUL for Buddy A.\n';
      rmSync(home(created.id), { recursive: true, force: true });
      const legacyHome = join(h.userDataDir, 'bots', created.id);
      mkdirSync(legacyHome, { recursive: true });
      writeFileSync(join(legacyHome, 'SOUL.md'), handEdited);

      const updated = await invoke('local-db:bots:update', { id: created.id, name: 'NewName' });

      expect(soul(created.id)).toBe(handEdited);
      expect(updated.identitySource).toBe(buildDefaultBotIdentity('OldName'));
      expect(latestIdentity(created.id)).toBe(buildDefaultBotIdentity('OldName'));
      expect(await reconcileBotProfileFolder(created.id)).not.toBeNull();
      expect(latestIdentity(created.id)).toBe(handEdited);
    });

    it('keeps a SOUL.md hand edit made while the rename save is paused', async () => {
      const created = await createDefaultBuddy('paused-save-hand-edit');
      const handEdited = 'User-authored SOUL for Buddy A.\n';
      let reachedTx!: () => void;
      let releaseTx!: () => void;
      const atTx = new Promise<void>(resolve => { reachedTx = resolve; });
      const resumeTx = new Promise<void>(resolve => { releaseTx = resolve; });
      const originalTx = h.tx!;
      let paused = false;
      h.tx = async (name, args) => {
        if (name === 'bots.updateProfile' && !paused) {
          paused = true;
          reachedTx();
          await resumeTx;
        }
        return originalTx(name, args);
      };
      try {
        const pending = invoke('local-db:bots:update', { id: created.id, name: 'NewName' });
        await atTx;
        writeFileSync(join(home(created.id), 'SOUL.md'), handEdited);
        releaseTx();
        const updated = await pending;
        expect(updated.identitySource).toBe(buildDefaultBotIdentity('NewName'));
      } finally {
        h.tx = originalTx;
      }

      expect(soul(created.id)).toBe(handEdited);
      expect(await reconcileBotProfileFolder(created.id)).not.toBeNull();
      expect(latestIdentity(created.id)).toBe(handEdited);
    });

    it('seeds a pre-check Home with committed config when the rename save is rejected', async () => {
      await createDefaultBuddy('taken-name', { name: 'Taken Name' });
      const created = await createDefaultBuddy('rejected-pre-check-home', {
        userContextSource: 'Old context',
      });
      rmSync(home(created.id), { recursive: true, force: true });

      await expect(invoke('local-db:bots:update', {
        id: created.id,
        name: 'Taken Name',
        userContextSource: 'New context',
      })).rejects.toMatchObject({ code: 'ALREADY_EXISTS' });

      expect(readFileSync(join(home(created.id), 'memories', 'USER.md'), 'utf8')).toBe('Old context');
      expect(soul(created.id)).toBe(buildDefaultBotIdentity('OldName'));
      expect(await reconcileBotProfileFolder(created.id)).toBeNull();
      const row = h
        .sqlite!.prepare(
          'SELECT capabilities_json AS capabilitiesJson FROM bot_profile_versions WHERE bot_id = ? ORDER BY version DESC LIMIT 1',
        )
        .get(created.id) as { capabilitiesJson: string };
      expect(JSON.parse(row.capabilitiesJson).userContextSource).toBe('Old context');
    });
  });

  it('returns the winner without removing the permanent workspace when a stale create loses the CAS', async () => {
    await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1',
      expectedCanonicalSessionId: null,
      expectedProfileVersion: 1,
    });
    const stale = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1',
      expectedCanonicalSessionId: null,
      expectedProfileVersion: 1,
    });

    expect(stale).toMatchObject({ created: false, canonicalSessionId: 'session-1' });
    expect(
      h.sqlite!.prepare("SELECT id FROM sessions WHERE source = 'bot' ORDER BY id").pluck().all(),
    ).toEqual(['session-1']);
    expect(h.remove).not.toHaveBeenCalled();
  });

  it('does not create a replacement after the Bot is paused during the canonical CAS', async () => {
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1',
      expectedCanonicalSessionId: null,
      expectedProfileVersion: 1,
    });
    const baseTx = h.tx!;
    h.tx = async (name, args) => {
      if (name === 'bots.replaceCanonicalSession') {
        h.sqlite!.prepare("UPDATE bot_profiles SET status = 'paused' WHERE id = 'bot-1'").run();
      }
      return baseTx(name, args);
    };
    try {
      await expect(
        createBotCanonicalSession({
          botId: 'bot-1',
          expectedCanonicalSessionId: created.canonicalSessionId,
          expectedProfileVersion: 1,
        }),
      ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    } finally {
      h.tx = baseTx;
    }

    expect(h.sqlite!.prepare('SELECT COUNT(*) FROM sessions').pluck().get()).toBe(1);
    expect(
      h
        .sqlite!.prepare('SELECT status FROM sessions WHERE id = ?')
        .pluck()
        .get(created.canonicalSessionId),
    ).toBe('active');
  });

  it('recovers a soft-deleted canonical without resurrecting the deleted Session', async () => {
    await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1',
      expectedCanonicalSessionId: null,
      expectedProfileVersion: 1,
    });
    h.sqlite!.prepare("UPDATE sessions SET status = 'deleted' WHERE id = 'session-1'").run();

    const recovered = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1',
      expectedCanonicalSessionId: 'session-1',
      expectedProfileVersion: 1,
    });

    expect(recovered).toMatchObject({ created: true, canonicalSessionId: 'session-2' });
    expect(
      h.sqlite!.prepare('SELECT status FROM sessions WHERE id = ?').pluck().get('session-1'),
    ).toBe('deleted');
  });

});

describe('Bots list conversation projection', () => {
  function insertMessage(
    sessionId: string,
    row: {
      id: string;
      role: 'user' | 'assistant' | 'tool_use';
      content: unknown;
      createdAt: number;
      rewindAt?: number;
      agentMeta?: unknown;
    },
  ): void {
    h.sqlite!
      .prepare(
        `INSERT INTO messages (id, client_id, session_id, role, content, tool_use_id, agent_meta, agent_kind, created_at, rewind_at)
         VALUES (?, ?, ?, ?, ?, NULL, ?, NULL, ?, ?)`,
      )
      .run(
        row.id,
        row.id,
        sessionId,
        row.role,
        JSON.stringify(row.content),
        row.agentMeta === undefined ? null : JSON.stringify(row.agentMeta),
        row.createdAt,
        row.rewindAt ?? null,
      );
  }

  async function canonicalFor(botId: string): Promise<string> {
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId,
      expectedCanonicalSessionId: null,
      expectedProfileVersion: 1,
    });
    return created.canonicalSessionId as string;
  }

  it('projects the latest visible canonical message as preview + timestamp', async () => {
    const sessionId = await canonicalFor('bot-1');
    insertMessage(sessionId, {
      id: 'm1',
      role: 'user',
      content: { text: 'Check the release branch' },
      createdAt: 1_000,
    });
    insertMessage(sessionId, {
      id: 'm2',
      role: 'assistant',
      content: 'Two checks are still red.',
      createdAt: 2_000,
    });

    const [projection] = await invoke('local-db:bots:list', undefined);
    expect(projection).toMatchObject({
      id: 'bot-1',
      lastMessagePreview: 'Two checks are still red.',
      lastMessageAt: 2_000,
    });
    const single = await invoke('local-db:bots:get', 'bot-1');
    expect(single.lastMessagePreview).toBe('Two checks are still red.');
  });

  it.each([
    { skipped: 0, pages: [4] },
    { skipped: 4, pages: [4, 96] },
    { skipped: 100, pages: [4, 96, 100] },
  ])('bounds preview pages with $skipped newer unpreviewable rows', async ({ skipped, pages }) => {
    const sessionId = await canonicalFor('bot-1');
    for (let i = 1; i <= 200; i++) {
      insertMessage(sessionId, { id: `reply-${i}`, role: 'assistant', createdAt: i,
        content: i > 200 - skipped ? '' : `Reply ${i}` });
    }
    const reads: number[] = [];
    observeBotReadConcurrency((sql, rows) => {
      if (sql.includes('from "messages"')) reads.push(rows.length);
    });
    const [projection] = await invoke('local-db:bots:list', undefined);
    expect(projection).toMatchObject({ lastMessagePreview: `Reply ${200 - skipped}`, lastMessageAt: 200 - skipped });
    expect(reads).toEqual(pages);
  });

  it.each([0, 100])('previews the last write in the same millisecond behind %i empty messages', async (empty) => {
    const sessionId = await canonicalFor('bot-1');
    insertMessage(sessionId, { id: 'z-old', role: 'user', content: 'Question', createdAt: 2000 });
    insertMessage(sessionId, { id: 'a-new', role: 'assistant', content: 'Answer', createdAt: 2000,
      agentMeta: { turnCompleted: true } });
    for (let i = 0; i < empty; i++) {
      insertMessage(sessionId, { id: `zz-empty-${i}`, role: 'assistant', content: '', createdAt: 2000 });
    }
    const expected = { lastMessagePreview: 'Answer', lastMessageRole: 'assistant', lastMessageAt: 2000 };
    for (let read = 0; read < 2; read++) {
      const [bot] = await invoke('local-db:bots:list', { lastReadAtByBotId: { 'bot-1': 1000 } });
      expect(bot).toMatchObject({ ...expected, unreadCount: 1 });
      expect(await invoke('local-db:bots:get', 'bot-1')).toMatchObject(expected);
      expect(await getBotRemoteResourceSource('bot-1')).toMatchObject({ ...expected, lastReplyAt: 2000 });
    }
  });

  it('refreshes the preview when a user writes in the same millisecond as the previous reply', async () => {
    const sessionId = await canonicalFor('bot-1');
    insertMessage(sessionId, { id: 'z-reply', role: 'assistant', content: 'Old reply', createdAt: 2000 });
    expect(await invoke('local-db:bots:list', undefined)).toMatchObject([{ lastMessagePreview: 'Old reply' }]);
    await new Promise<void>(resolve => setImmediate(resolve));
    insertMessage(sessionId, { id: 'a-user', role: 'user', content: 'New input', createdAt: 2000 });
    const expected = { lastMessagePreview: 'New input', lastMessageRole: 'user', lastMessageAt: 2000 };
    expect(await invoke('local-db:bots:list', undefined)).toMatchObject([expected]);
    expect(await invoke('local-db:bots:get', 'bot-1')).toMatchObject(expected);
    expect(await getBotRemoteResourceSource('bot-1')).toMatchObject({ ...expected, lastReplyAt: 2000 });
  });

  it('finds a tied reply when a newer input arrives between preview pages', async () => {
    const sessionId = await canonicalFor('bot-1');
    insertMessage(sessionId, { id: 'answer', role: 'assistant', content: 'Answer', createdAt: 1000 });
    for (let i = 0; i < 4; i++) {
      insertMessage(sessionId, { id: `child-${i}`, role: 'assistant', content: 'Internal', createdAt: 1000,
        agentMeta: { parentUuid: 'call_abc123' } });
    }
    let reads = 0;
    observeBotReadConcurrency((sql) => {
      if (sql.includes('from "messages"') && ++reads === 1) {
        insertMessage(sessionId, { id: 'next', role: 'user', content: 'Next', createdAt: 2000 });
      }
    });
    expect(await invoke('local-db:bots:get', 'bot-1')).toMatchObject({ lastMessagePreview: 'Answer', lastMessageAt: 1000 });
    expect(reads).toBe(2);
    expect(await invoke('local-db:bots:get', 'bot-1')).toMatchObject({ lastMessagePreview: 'Next', lastMessageAt: 2000 });
  });

  it('finds the only visible reply when the newest hidden row is rewound mid-scan', async () => {
    const sessionId = await canonicalFor('bot-1');
    for (let i = 0; i < 101; i++) {
      insertMessage(sessionId, {
        id: `scan-preview-${i}`, role: 'assistant', createdAt: 2000 + i,
        content: i === 0 ? 'Scan visible reply' : `<!-- scan preview hidden ${i} -->`,
      });
    }
    const render = previews.markdownPreviewText;
    let formatted = 0;
    let rewound = false;
    const spy = vi.spyOn(previews, 'markdownPreviewText').mockImplementation((text, options) => {
      if (++formatted === 10) {
        setImmediate(() => {
          h.sqlite!.prepare('UPDATE messages SET rewind_at = 3000 WHERE id = ?').run('scan-preview-100');
          rewound = true;
        });
      }
      return render(text, options);
    });
    try {
      expect(await invoke('local-db:bots:list', undefined)).toMatchObject([
        { lastMessagePreview: 'Scan visible reply', lastMessageAt: 2000 },
      ]);
      expect(rewound).toBe(true);
      expect(await invoke('local-db:bots:list', undefined)).toMatchObject([
        { lastMessagePreview: 'Scan visible reply', lastMessageAt: 2000 },
      ]);
    } finally {
      spy.mockRestore();
    }
  });

  it('keeps public commentary out of local and remote preview reads while generating', async () => {
    const sessionId = await canonicalFor('bot-1');
    insertMessage(sessionId, { id: 'user', role: 'user', content: 'Question', createdAt: 1000 });
    for (let n = 0; n < 8; n++) insertMessage(sessionId, { id: `progress-${n}`, role: 'assistant', content: 'Tool preamble', createdAt: 2000 + n });
    h.getSession.mockReturnValue({ isTurnRunning: () => true, compactSession: vi.fn() });
    const single = await invoke('local-db:bots:get', 'bot-1');
    expect(single.lastMessagePreview).toBe('Question');
    const { getBotRemoteResourceSource } = await import('../bots');
    expect((await getBotRemoteResourceSource('bot-1')).lastMessagePreview).toBe('Question');
    insertMessage(sessionId, { id: 'sealed', role: 'assistant', content: 'Final answer', agentMeta: { turnCompleted: true }, createdAt: 3000 });
    expect((await getBotRemoteResourceSource('bot-1')).lastMessagePreview).toBe('Final answer');
    h.getSession.mockReturnValue(null);
    expect((await invoke('local-db:bots:get', 'bot-1')).lastMessagePreview).toBe('Final answer');
  });

  it('reports no conversation for a Bot whose canonical task is still empty', async () => {
    await canonicalFor('bot-1');
    const single = await invoke('local-db:bots:get', 'bot-1');
    expect(single.lastMessagePreview).toBeNull();
    expect(single.lastMessageAt).toBeNull();
  });

  it('skips rewind-truncated, tool, hidden auto-resume and unextractable rows', async () => {
    const sessionId = await canonicalFor('bot-1');
    insertMessage(sessionId, {
      id: 'm1',
      role: 'user',
      content: { text: 'The only real message' },
      createdAt: 1_000,
    });
    insertMessage(sessionId, {
      id: 'm2',
      role: 'assistant',
      content: 'Rolled back by rewind',
      createdAt: 2_000,
      rewindAt: 2_500,
    });
    insertMessage(sessionId, {
      id: 'm3',
      role: 'tool_use',
      content: { name: 'Bash', input: {} },
      createdAt: 3_000,
    });
    insertMessage(sessionId, {
      id: 'm4',
      role: 'user',
      content: { text: 'continue' },
      createdAt: 4_000,
      agentMeta: { autoResume: true },
    });
    insertMessage(sessionId, {
      id: 'm5',
      role: 'user',
      content: { attachments: ['a.png'] },
      createdAt: 5_000,
    });

    const single = await invoke('local-db:bots:get', 'bot-1');
    expect(single.lastMessagePreview).toBe('The only real message');
    expect(single.lastMessageAt).toBe(1_000);
  });

  it('never leaks one Bot conversation into another Bot row', async () => {
    await invoke('local-db:bots:create', { id: 'bot-2', name: 'Research Bot' });
    const first = await canonicalFor('bot-1');
    const second = await canonicalFor('bot-2');
    insertMessage(first, {
      id: 'm1',
      role: 'assistant',
      content: 'Belongs to bot-1',
      createdAt: 1_000,
    });
    insertMessage(second, {
      id: 'm2',
      role: 'assistant',
      content: 'Belongs to bot-2',
      createdAt: 2_000,
    });

    const rows = (await invoke('local-db:bots:list', undefined)) as Array<{
      id: string;
      lastMessagePreview: string | null;
    }>;
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get('bot-1')?.lastMessagePreview).toBe('Belongs to bot-1');
    expect(byId.get('bot-2')?.lastMessagePreview).toBe('Belongs to bot-2');
  });

  it('honours the /clear boundary of the canonical task', async () => {
    const sessionId = await canonicalFor('bot-1');
    insertMessage(sessionId, {
      id: 'm1',
      role: 'assistant',
      content: 'Before clear',
      createdAt: 1_000,
    });
    h.sqlite!.prepare('UPDATE sessions SET cleared_at = 1500 WHERE id = ?').run(sessionId);

    let single = await invoke('local-db:bots:get', 'bot-1');
    expect(single.lastMessagePreview).toBeNull();

    insertMessage(sessionId, {
      id: 'm2',
      role: 'assistant',
      content: 'After clear',
      createdAt: 2_000,
    });
    single = await invoke('local-db:bots:get', 'bot-1');
    expect(single.lastMessagePreview).toBe('After clear');
  });

  it('keeps the Bot conversation preview out of the device-link projection', async () => {
    const sessionId = await canonicalFor('bot-1');
    insertMessage(sessionId, {
      id: 'm1',
      role: 'assistant',
      content: 'Local only',
      createdAt: 1_000,
    });
    const remote = await runDeviceLinkInvokeContext(
      { controllerDeviceId: 'mobile-1', channel: 'local-db:bots:get' },
      () => h.handlers.get('local-db:bots:get')!({}, 'bot-1'),
    );
    expect(remote).not.toHaveProperty('lastMessagePreview');
  });

  it('reports who sent the latest visible message', async () => {
    const sessionId = await canonicalFor('bot-1');
    insertMessage(sessionId, {
      id: 'm1',
      role: 'assistant',
      content: 'Reply first',
      createdAt: 1_000,
    });
    expect((await invoke('local-db:bots:get', 'bot-1')).lastMessageRole).toBe('assistant');

    insertMessage(sessionId, {
      id: 'm2',
      role: 'user',
      content: { text: 'Then the user' },
      createdAt: 2_000,
    });
    expect((await invoke('local-db:bots:get', 'bot-1')).lastMessageRole).toBe('user');

    await invoke('local-db:bots:create', { id: 'bot-empty', name: 'Empty Bot' });
    expect((await invoke('local-db:bots:get', 'bot-empty')).lastMessageRole).toBeNull();
  });
});

describe('Bots list unread projection', () => {
  function insertMessage(
    sessionId: string,
    row: {
      id: string;
      role: 'user' | 'assistant' | 'tool_use';
      content: unknown;
      createdAt: number;
      rewindAt?: number;
      agentMeta?: unknown;
    },
  ): void {
    h.sqlite!
      .prepare(
        `INSERT INTO messages (id, client_id, session_id, role, content, tool_use_id, agent_meta, agent_kind, created_at, rewind_at)
         VALUES (?, ?, ?, ?, ?, NULL, ?, NULL, ?, ?)`,
      )
      .run(
        row.id,
        row.id,
        sessionId,
        row.role,
        JSON.stringify(row.content),
        row.agentMeta === undefined ? null : JSON.stringify(row.agentMeta),
        row.createdAt,
        row.rewindAt ?? null,
      );
  }

  async function canonicalFor(botId: string): Promise<string> {
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId,
      expectedCanonicalSessionId: null,
      expectedProfileVersion: 1,
    });
    return created.canonicalSessionId as string;
  }

  async function unreadFor(
    botId: string,
    lastReadAtByBotId?: Record<string, number>,
  ): Promise<number> {
    const rows = (await invoke(
      'local-db:bots:list',
      lastReadAtByBotId ? { lastReadAtByBotId } : undefined,
    )) as Array<{ id: string; unreadCount: number }>;
    return rows.find((row) => row.id === botId)!.unreadCount;
  }

  it('keeps private topic model choices separate from the main chat, profile edits and legacy topics', async () => {
    const botId = 'bot-1';
    const rootSessionId = await canonicalFor(botId);
    const db = h.sqlite!;
    const client = currentDb.getDbClient();
    db.prepare(`UPDATE sessions SET agent_kind = 'codex', model = 'main-model', provider_id = 'remote-source',
      agent_device_id = 'remote-mac', effort = 'medium', fast_mode = 1 WHERE id = ?`).run(rootSessionId);
    const open = (rootClientId: string) => invoke('local-db:bots:dm-thread:ensure', { botId, rootSessionId, rootClientId });
    for (const id of ['first', 'second', 'legacy']) insertMessage(rootSessionId, { id, role: 'user', content: id, createdAt: 1 });
    const { sessionId: first } = await open('first');
    const { sessionId: second } = await open('second');
    const { sessionId: legacy } = await open('legacy');
    db.prepare('DELETE FROM bot_lifecycle_events WHERE session_id = ?').run(legacy);
    const ids: string[] = [first, second, legacy];
    expect(db.prepare(`SELECT agent_kind, model, provider_id, agent_device_id, effort, fast_mode FROM sessions WHERE id = ?`)
      .get(first)).toEqual({ agent_kind: 'codex', model: 'main-model', provider_id: 'remote-source',
        agent_device_id: 'remote-mac', effort: 'medium', fast_mode: 1 });
    expect([...(await followingDmThreads(client, ids)).keys()].sort()).toEqual([first, second].sort());
    const rows = ids.map(id => ({ id, source: 'bot', status: 'active', model: 'main-model' }));
    const selected = vi.fn();
    configureDmThreadModels(async () => null, undefined, selected);
    try {
      const busy = await projectDmThreadModels(client, rows);
      expect(busy.map(row => row.dmThreadFollowsRoot)).toEqual([true, true, undefined]);
      expect(await projectDmThreadModels(client, rows, 'remote')).toEqual(rows);
      await recordDmThreadModelChoice(client, second, 'obsolete-receipt');
      expect(selected).not.toHaveBeenCalled();
      expect((await projectDmThreadModels(client, [rows[1]!]))[0]?.dmThreadFollowsRoot).toBe(true);
      await recordDmThreadModelChoice(client, second);
      await recordDmThreadModelChoice(client, second);
      expect(selected).toHaveBeenCalledExactlyOnceWith(client, second);
      const reopened = await projectDmThreadModels(currentDb.getDbClient(), rows);
      expect(reopened.map(row => row.dmThreadFollowsRoot)).toEqual([true, undefined, undefined]);
    } finally {
      configureDmThreadModels(undefined);
    }
    db.prepare("UPDATE sessions SET model = 'next-model' WHERE id = ?").run(rootSessionId);
    expect(await open('second')).toMatchObject({ created: false, sessionId: second });
    expect([...(await followingDmThreads(currentDb.getDbClient(), ids)).keys()]).toEqual([first]);
    configureDmThreadModels(async (_id, root) => {
      const saved = await readDmRootModel(client, botId, root);
      return saved ? { ...saved.route, agentKind: 'codex', agentDeviceId: saved.route.agentDeviceId ?? null } : null;
    });
    try {
      expect((await projectDmThreadModels(client, rows)).map(row => row.model))
        .toEqual(['next-model', 'main-model', 'main-model']);
    } finally {
      configureDmThreadModels(undefined);
    }
    await invoke('local-db:bots:update', { id: botId, capabilities: {
      modelChainOverride: [{ harness: 'codex', model: 'new-profile', providerId: 'openai', effort: 'high', fastMode: false }],
    } });
    const baseline = db.prepare('SELECT scheduled_model_baseline FROM sessions WHERE id = ?').pluck();
    expect(baseline.get(rootSessionId)).toBeTruthy();
    for (const id of ids) expect(baseline.get(id)).toBeNull();
  });

  it('isolates a broken topic preview in a batch while enforcing the owner and permission boundary', async () => {
    const botId = 'bot-1';
    const rootSessionId = await canonicalFor(botId);
    const rows = [];
    for (const rootClientId of ['broken', 'healthy']) {
      insertMessage(rootSessionId, { id: rootClientId, role: 'user', content: rootClientId, createdAt: 1 });
      const { sessionId } = await invoke('local-db:bots:dm-thread:ensure', { botId, rootSessionId, rootClientId });
      rows.push({ id: sessionId as string, source: 'bot', status: 'active', model: 'saved' });
    }
    h.sqlite!.prepare("UPDATE sessions SET model = 'next' WHERE id = ?").run(rootSessionId);
    const logQuery = vi.fn();
    h.db = drizzle(h.sqlite!, { logger: { logQuery } });
    const client = currentDb.getDbClient();
    const failed = rows[0]!.id;
    configureDmThreadModels(async (id, _rootId, { root }) => {
      if (id === failed) throw Error('bad configuration');
      return { ...root.route, agentKind: 'codex' };
    });
    try {
      const projected = await projectDmThreadModels(client, rows);
      expect(projected.map(row => row.model)).toEqual(['saved', 'next']);
      expect(projected.map(row => row.dmThreadFollowsRoot)).toEqual([true, true]);
      expect(logQuery).toHaveBeenCalledTimes(2);
      await expect(projectDmThreadModels(client, rows.slice(0, 1))).rejects.toThrow('bad configuration');
      for (const code of ['PERMISSION_DENIED', 'PRECONDITION_FAILED']) {
        configureDmThreadModels(async () => { throw Object.assign(Error(code), { code }); });
        await expect(projectDmThreadModels(client, rows)).rejects.toHaveProperty('code', code);
      }
    } finally {
      configureDmThreadModels(undefined);
    }
  });

  it.each([false, true])('retires only the obsolete private topic profile request (scheduled=%s)', async scheduled => {
    const botId = 'bot-1';
    const rootSessionId = await canonicalFor(botId);
    const rootClientId = 'legacy-topic';
    insertMessage(rootSessionId, { id: rootClientId, role: 'user', content: 'legacy', createdAt: 1 });
    const { sessionId } = await invoke('local-db:bots:dm-thread:ensure', { botId, rootSessionId, rootClientId });
    const client = currentDb.getDbClient();
    const db = h.sqlite!;
    const baseline = {
      scopeId: scheduled ? 'schedule' : `${sessionId}:profile:2`, agentKind: 'codex', model: 'chosen',
      providerId: 'openai', effort: 'high', fastMode: false, permissionMode: 'ask',
    };
    const raw = JSON.stringify({ ...baseline, pendingBotProfileVersion: 2 });
    db.prepare("UPDATE sessions SET scheduled_model_baseline = ?, model = 'existing' WHERE id = ?").run(raw, sessionId);
    const read = async () => (await readBotRouteRows(client, [sessionId], 'apply'))[0]!;
    expect(await releaseDmThreadPendingProfile(client, await read())).toBe(false);
    db.prepare('DELETE FROM bot_lifecycle_events WHERE session_id = ?').run(sessionId);
    const legacy = await read();
    db.prepare("UPDATE sessions SET pending_model_choice = 'newer' WHERE id = ?").run(sessionId);
    expect(await releaseDmThreadPendingProfile(client, legacy)).toBe(false);
    db.prepare('UPDATE sessions SET pending_model_choice = NULL WHERE id = ?').run(sessionId);
    expect(await releaseDmThreadPendingProfile(client, legacy)).toBe(true);
    expect(await releaseDmThreadPendingProfile(client, legacy)).toBe(false);
    const result = await read();
    expect(result.model).toBe('existing');
    expect(result.scheduledModelBaseline && JSON.parse(result.scheduledModelBaseline)).toEqual(scheduled ? baseline : null);
  });

  it('refuses local Host topic creation and reuse before permission or workspace writes', async () => {
    const rootSessionId = await canonicalFor('bot-1');
    const body = { botId: 'bot-1', rootSessionId, rootClientId: 'existing' };
    for (const id of ['existing', 'new']) {
      insertMessage(rootSessionId, { id, role: 'user', content: id, createdAt: 1 });
    }
    const channel = 'local-db:bots:dm-thread:ensure';
    const first = await invoke(channel, body);
    const sibling = await ensureBotChannelLaneSession({ botId: 'bot-1', routeKey: 'im:telegram:777:dm', title: 'Sibling' });
    if (!sibling.ok) throw new Error('Channel fixture was not created');
    const db = h.sqlite!;
    db.prepare("UPDATE sessions SET permission_mode = 'ask' WHERE id IN (?, ?)").run(first.sessionId, sibling.sessionId);
    const changes = () => db.prepare('SELECT total_changes()').pluck().get();
    const before = changes();
    const prepare = vi.spyOn(await import('../../../maker-ipc/botWorkspaceRuntime.js'), 'privateBotWorkspace');
    const tx = vi.fn(h.tx!);
    h.tx = tx;
    const originalMode = isHostClientMode();
    try {
      setHostClientMode(true);
      const outcomes = await Promise.allSettled([
        invoke(channel, body), invoke(channel, { ...body, rootClientId: 'new' }),
      ]);
      expect(changes()).toBe(before);
      expect(prepare).not.toHaveBeenCalled();
      expect(tx).not.toHaveBeenCalled();
      for (const outcome of outcomes) expect(outcome).toMatchObject({
        status: 'rejected', reason: { code: 'UNSUPPORTED_CAPABILITY' },
      });
    } finally {
      setHostClientMode(originalMode);
      prepare.mockRestore();
    }
  });

  it('refuses a local Host topic list before patching a reply or acknowledging its settlement', async () => {
    const rootSessionId = await canonicalFor('bot-1');
    const body = { botId: 'bot-1', rootSessionId };
    insertMessage(rootSessionId, { id: 'root', role: 'user', content: 'Root', createdAt: 1 });
    const { sessionId } = await invoke('local-db:bots:dm-thread:ensure', { ...body, rootClientId: 'root' });
    insertMessage(sessionId, { id: 'reply', role: 'assistant', content: 'Accepted', createdAt: 2,
      agentMeta: { samplingAttemptPending: { runtimeId: 'finished' }, turnCompleted: true } });
    const { assistantSamplingSettlements } = await import('../../../assistantSamplingSettlement.js');
    const record = assistantSamplingSettlements.put({ sessionId, persistId: 'reply', patch: { samplingAttemptPending: false } });
    const bytes = readFileSync(record.file);
    const meta = () => h.sqlite!.prepare('SELECT agent_meta FROM messages WHERE session_id = ? AND client_id = ?')
      .pluck().get(sessionId, 'reply');
    const before = meta();
    const originalMode = isHostClientMode();
    try {
      setHostClientMode(true);
      const [outcome] = await Promise.allSettled([invoke('local-db:bots:dm-thread:list', body)]);
      expect(meta()).toBe(before);
      expect(readFileSync(record.file)).toEqual(bytes);
      expect(outcome).toMatchObject({ status: 'rejected', reason: { code: 'UNSUPPORTED_CAPABILITY' } });
    } finally {
      setHostClientMode(originalMode);
    }
    const rows = await invoke('local-db:bots:dm-thread:list', body);
    expect(rows).toEqual([expect.objectContaining({ sessionId, replyCount: 1 })]);
    expect(JSON.parse(meta() as string)).toMatchObject({ samplingAttemptPending: false, turnCompleted: true });
    expect(existsSync(record.file)).toBe(false);
  });

  async function topicsFor(ownerKey: string, count: number) {
    h.ownerScopeKey = `${ownerKey}:1`;
    const main = await canonicalFor('bot-1');
    const topics: string[] = [];
    for (let index = 0; index < count; index += 1) {
      insertMessage(main, { id: `root-${index}`, role: 'user', content: { text: `Root ${index}` }, createdAt: 10 + index });
      topics.push((await invoke('local-db:bots:dm-thread:ensure', { botId: 'bot-1', rootSessionId: main, rootClientId: `root-${index}` })).sessionId);
    }
    const { registerBotRemoteResourceProvider } = await import('../botRemoteResourceProvider');
    const { remoteResourceRegistry } = await import('../../../device-link/remoteResourceRegistry');
    registerBotRemoteResourceProvider();
    const client = { protocolVersion: 1, primitives: ['markdown'] } as const;
    const phone = { controllerDeviceId: 'phone' };
    return {
      main, topics,
      row: async () => (await remoteResourceRegistry.list(phone, { client: { ...client, primitives: [...client.primitives] }, collectionId: 'teammates' }))
        .items.find(item => item.ref.id === 'bot-1')!.display as unknown as Record<string, unknown>,
      read: (threadSessionId: string, at: number) => remoteResourceRegistry.invoke(phone, {
        client: { ...client, primitives: [...client.primitives] }, collectionId: 'teammates', actionId: 'read',
        resourceRef: { collectionId: 'teammates', kind: 'bot', id: 'bot-1' }, input: { at, threadSessionId },
      }) as Promise<unknown>,
      unread: async () => {
        const [profile] = await invoke('local-db:bots:list', undefined);
        const byId = new Map(profile.sessions.map((session: { id: string; unreadCount?: number }) => [session.id, session.unreadCount]));
        return topics.map(id => byId.get(id));
      },
    };
  }

  it('clears exactly the topic a phone has read, even behind 2000 newer read records and after a reopen', async () => {
    const { main, topics: [first, second], row, read, unread } = await topicsFor('phone-reads-topic', 2);
    markBotReadPositions({ 'bot-1': 1000, ...Object.fromEntries(Array.from({ length: 2000 }, (_, index) => [`thread:other-${index}`, 9_000_000 + index])) });
    insertMessage(main, { id: 'main-reply', role: 'assistant', content: 'Main reply', createdAt: 2000, agentMeta: { turnCompleted: true } });
    for (const [index, id] of [first!, first!, second!].entries()) {
      insertMessage(id, { id: `topic-reply-${index}`, role: 'assistant', content: `Topic reply ${index}`, createdAt: 3000 + index, agentMeta: { turnCompleted: true } });
    }
    expect(await row()).toMatchObject({ unreadCount: 1, topicUnreadCount: 3, topicPreview: 'Topic reply 2', topicTimestamp: 3002 });
    expect(await unread()).toEqual([2, 1]);
    await expect(read(first!, Date.now())).resolves.toEqual({ effects: [], lastReadAt: 3001 });
    expect(await row()).toMatchObject({ unreadCount: 1, topicUnreadCount: 1 });
    expect(await unread()).toEqual([0, 1]);
    const file = JSON.parse(readFileSync(appSessionState.ownerScopedUserDataPath('bot-read-state.json'), 'utf8'));
    expect(file.positions[`thread:${first}`]).toBe(3001);
    expect(file.positions[`thread:${second}`]).toBe(1);
    expect(Object.keys(file.positions)).toHaveLength(2003);
    expect(Object.keys(file.acknowledgedPositions)).toHaveLength(2002);
  });

  it('seeds pre-existing unseeded topics as read on first scan and counts only subsequent replies', async () => {
    const { main, row, read } = await topicsFor('legacy-historical-topic', 0);
    const historicalId = 'legacy-topic-with-replies';
    const emptyHistoricalId = 'legacy-topic-empty';
    for (const [index, id] of [historicalId, emptyHistoricalId].entries()) {
      insertMessage(main, { id: `legacy-root-${index}`, role: 'user', content: { text: `Legacy root ${index}` }, createdAt: 100 + index });
      h.sqlite!.prepare('INSERT INTO sessions (id, title, source, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, id, 'bot', 'active', 200 + index, 200 + index);
      h.sqlite!.prepare('INSERT INTO bot_session_links (id, bot_id, session_id, role, route_key, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(`link-${id}`, 'bot-1', id, 'thread', `dm-thread:${main}:legacy-root-${index}`, 200 + index);
    }
    insertMessage(historicalId, { id: 'hist-1', role: 'assistant', content: 'Old reply 1', createdAt: 1000, agentMeta: { turnCompleted: true } });
    insertMessage(historicalId, { id: 'hist-2', role: 'assistant', content: 'Old reply 2', createdAt: 2000, agentMeta: { turnCompleted: true } });
    markBotReadPositions({ 'bot-1': 500 });

    const [listed] = await invoke('local-db:bots:list', undefined);
    const listedById = new Map<string, { unreadCount?: number; lastMessagePreview?: string | null; lastMessageAt?: number | null }>(
      listed.sessions.map((session: { id: string; unreadCount?: number; lastMessagePreview?: string | null; lastMessageAt?: number | null }) => [session.id, session]),
    );
    expect(listedById.get(historicalId)).toMatchObject({ unreadCount: 0, lastMessagePreview: 'Old reply 2', lastMessageAt: 2000 });
    expect(listedById.get(emptyHistoricalId)).toMatchObject({ unreadCount: 0, lastMessagePreview: null, lastMessageAt: null });
    expect(await row()).toMatchObject({ unreadCount: 0, topicUnreadCount: 0 });
    const seededFile = JSON.parse(readFileSync(appSessionState.ownerScopedUserDataPath('bot-read-state.json'), 'utf8'));
    expect(seededFile.positions[`thread:${historicalId}`]).toBe(2000);
    expect(seededFile.positions[`thread:${emptyHistoricalId}`]).toBe(1);
    expect(seededFile.acknowledgedPositions[`thread:${historicalId}`]).toBeUndefined();

    insertMessage(historicalId, { id: 'hist-3', role: 'assistant', content: 'New reply after upgrade', createdAt: 3000, agentMeta: { turnCompleted: true } });
    insertMessage(emptyHistoricalId, { id: 'empty-1', role: 'assistant', content: 'First reply in old empty topic', createdAt: 3100, agentMeta: { turnCompleted: true } });
    expect(await row()).toMatchObject({ unreadCount: 0, topicUnreadCount: 2, topicPreview: 'First reply in old empty topic', topicTimestamp: 3100 });
    const [afterNewReply] = await invoke('local-db:bots:list', { lastReadAtByBotId: { 'bot-1': 9000 } });
    const afterById = new Map<string, number | undefined>(
      afterNewReply.sessions.map((session: { id: string; unreadCount?: number }) => [session.id, session.unreadCount]),
    );
    expect(afterById.get(historicalId)).toBe(1);
    expect(afterById.get(emptyHistoricalId)).toBe(1);

    await expect(read(historicalId, 9000)).resolves.toEqual({ effects: [], lastReadAt: 3000 });
    expect(await row()).toMatchObject({ unreadCount: 0, topicUnreadCount: 1 });
  });

  it('offers a topic line only while it is newer than the latest private-chat message', async () => {
    const { main, topics: [topic], row } = await topicsFor('newest-line', 1);
    insertMessage(main, { id: 'main-100', role: 'assistant', content: 'Main at 100', createdAt: 100, agentMeta: { turnCompleted: true } });
    insertMessage(topic!, { id: 'topic-110', role: 'assistant', content: 'Topic at 110', createdAt: 110, agentMeta: { turnCompleted: true } });
    h.sqlite!.prepare('UPDATE sessions SET active_turn_started_at = 105, last_turn_ended_at = 120 WHERE id = ?').run(main);
    expect(await row()).toMatchObject({ preview: 'Main at 100', topicPreview: 'Topic at 110', topicTimestamp: 110 });
    insertMessage(main, { id: 'main-130', role: 'user', content: { text: 'Main at 130' }, createdAt: 130 });
    const later = await row();
    expect(later).toMatchObject({ preview: 'Main at 130', topicUnreadCount: 1 });
    expect(later).not.toHaveProperty('topicPreview');
    expect(later).not.toHaveProperty('topicTimestamp');
  });

  it('holds a topic read until a written reply has settled, and moves on once it has', async () => {
    const { topics: [topic], read, unread } = await topicsFor('late-reply', 1);
    insertMessage(topic!, { id: 'slow', role: 'assistant', content: 'Slow', createdAt: 2000,
      agentMeta: { samplingAttemptPending: { runtimeId: 'finished' }, turnCompleted: true } });
    insertMessage(topic!, { id: 'quick', role: 'assistant', content: 'Quick', createdAt: 3000, agentMeta: { turnCompleted: true } });
    const { assistantSamplingSettlements } = await import('../../../assistantSamplingSettlement.js');
    assistantSamplingSettlements.put({ sessionId: topic!, persistId: 'slow', patch: { samplingAttemptPending: false } });
    const messageApi = await import('../messages.js');
    const patch = vi.spyOn(messageApi, 'patchMessageAgentMetaWithResult').mockRejectedValue(new Error('transient SQLite failure'));
    try {
      await expect(read(topic!, 9000)).resolves.toEqual({ effects: [], lastReadAt: 0 });
    } finally { patch.mockRestore(); }
    expect(await unread()).toEqual([2]);
    await expect(read(topic!, 9000)).resolves.toEqual({ effects: [], lastReadAt: 3000 });
    expect(await unread()).toEqual([0]);
  });

  it('keeps a first topic seed before an accepted reply while its settlement write is failing', async () => {
    const { main } = await topicsFor('legacy-first-seed-settlement-failure', 0);
    const id = 'legacy-unseeded-settlement-topic';
    insertMessage(main, { id: 'legacy-settlement-root', role: 'user', content: 'Root', createdAt: 10 });
    h.sqlite!.prepare('INSERT INTO sessions (id, title, source, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, id, 'bot', 'active', 20, 20);
    h.sqlite!.prepare('INSERT INTO bot_session_links (id, bot_id, session_id, role, route_key, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(`link-${id}`, 'bot-1', id, 'thread', `dm-thread:${main}:legacy-settlement-root`, 20);
    insertMessage(id, { id: 'older', role: 'assistant', content: 'Older reply', createdAt: 40,
      agentMeta: { turnCompleted: true } });
    insertMessage(id, { id: 'accepted', role: 'assistant', content: 'Accepted reply', createdAt: 50,
      agentMeta: { agentMessageId: 'item-50', samplingAttemptPending: { runtimeId: 'finished' }, turnCompleted: true } });
    insertMessage(id, { id: 'newer', role: 'assistant', content: 'Newer visible reply', createdAt: 60,
      agentMeta: { turnCompleted: true } });
    const { assistantSamplingSettlements } = await import('../../../assistantSamplingSettlement.js');
    assistantSamplingSettlements.put({ sessionId: id, persistId: 'accepted', patch: { samplingAttemptPending: false } });
    const messageApi = await import('../messages.js');
    const patch = vi.spyOn(messageApi, 'patchMessageAgentMetaWithResult').mockRejectedValue(new Error('transient SQLite failure'));
    try {
      await invoke('local-db:bots:list', undefined);
      const file = JSON.parse(readFileSync(appSessionState.ownerScopedUserDataPath('bot-read-state.json'), 'utf8'));
      expect(file.positions[`thread:${id}`]).toBe(49);
    } finally { patch.mockRestore(); }

    const [listed] = await invoke('local-db:bots:list', undefined);
    expect(listed.sessions.find((session: { id: string }) => session.id === id)?.unreadCount).toBe(2);
    expect(assistantSamplingSettlements.list(id)).toEqual([]);
  });

  it('keeps the first topic seed when its ledger write fails before a later reply arrives', async () => {
    const { main } = await topicsFor('legacy-topic-seed-write-failure', 0);
    const id = 'legacy-topic-seed-write-failure';
    insertMessage(main, { id: 'legacy-seed-root', role: 'user', content: 'Root', createdAt: 10 });
    h.sqlite!.prepare('INSERT INTO sessions (id, title, source, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, id, 'bot', 'active', 20, 20);
    h.sqlite!.prepare('INSERT INTO bot_session_links (id, bot_id, session_id, role, route_key, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(`link-${id}`, 'bot-1', id, 'thread', `dm-thread:${main}:legacy-seed-root`, 20);
    insertMessage(id, { id: 'first-reply', role: 'assistant', content: 'First reply', createdAt: 100, agentMeta: { turnCompleted: true } });

    const write = vi.spyOn(fs, 'writeFileSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
    });
    try {
      const [initial] = await invoke('local-db:bots:list', undefined);
      expect(initial.sessions.find((session: { id: string }) => session.id === id)?.unreadCount).toBe(0);
      expect(write).toHaveBeenCalledOnce();
      expect(String(write.mock.calls[0]?.[0])).toMatch(/\.bot-read-state\.json\.\d+\.[\da-f-]+\.tmp$/);
    } finally {
      write.mockRestore();
    }
    const readStateFile = appSessionState.ownerScopedUserDataPath('bot-read-state.json');
    const afterFailedSeed = existsSync(readStateFile) ? JSON.parse(readFileSync(readStateFile, 'utf8')) : { positions: {} };
    expect(afterFailedSeed.positions[`thread:${id}`]).toBeUndefined();

    insertMessage(id, { id: 'second-reply', role: 'assistant', content: 'Second reply', createdAt: 200, agentMeta: { turnCompleted: true } });
    const [listed] = await invoke('local-db:bots:list', undefined);
    expect(listed.sessions.find((session: { id: string }) => session.id === id)?.unreadCount).toBe(1);
    const state = JSON.parse(readFileSync(appSessionState.ownerScopedUserDataPath('bot-read-state.json'), 'utf8'));
    expect(state.positions[`thread:${id}`]).toBe(100);
    expect(state.acknowledgedPositions[`thread:${id}`]).toBeUndefined();
  });

  it('keeps a newly created topic seed in the ledger after its first write fails', async () => {
    const { main } = await topicsFor('new-topic-seed-write-failure', 0);
    insertMessage(main, { id: 'new-topic-seed-root', role: 'user', content: 'Root', createdAt: 10 });
    const write = vi.spyOn(fs, 'writeFileSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
    });
    let id = '';
    try {
      const created = await invoke('local-db:bots:dm-thread:ensure', {
        botId: 'bot-1', rootSessionId: main, rootClientId: 'new-topic-seed-root',
      });
      id = created.sessionId;
      expect(created).toMatchObject({ ok: true, created: true });
      expect(write).toHaveBeenCalledOnce();
      expect(String(write.mock.calls[0]?.[0])).toMatch(/\.bot-read-state\.json\.\d+\.[\da-f-]+\.tmp$/);
    } finally {
      write.mockRestore();
    }

    insertMessage(id, { id: 'new-topic-reply', role: 'assistant', content: 'First reply', createdAt: 200, agentMeta: { turnCompleted: true } });
    const [listed] = await invoke('local-db:bots:list', undefined);
    expect(listed.sessions.find((session: { id: string }) => session.id === id)?.unreadCount).toBe(1);
    const state = JSON.parse(readFileSync(appSessionState.ownerScopedUserDataPath('bot-read-state.json'), 'utf8'));
    expect(state.positions[`thread:${id}`]).toBe(1);
    expect(state.acknowledgedPositions[`thread:${id}`]).toBeUndefined();
  });

  it('refreshes settlements between companion reads before seeding a later topic', async () => {
    const { topics: [firstTopic] } = await topicsFor('legacy-cross-companion-settlement', 1);
    await invoke('local-db:bots:create', { id: 'bot-2', name: 'Second', avatar: '🌱', capabilities: { harness: 'pi', model: 'grok-4.5', permissions: 'trusted' } });
    const secondMain = (await invoke('local-db:bots:create-canonical-session', { botId: 'bot-2', expectedCanonicalSessionId: null, expectedProfileVersion: 1 })).canonicalSessionId;
    insertMessage(secondMain, { id: 'other-root', role: 'user', content: { text: 'Root' }, createdAt: 10 });
    const secondTopic = 'legacy-unseeded-cross-companion-topic';
    h.sqlite!.prepare('INSERT INTO sessions (id, title, source, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(secondTopic, secondTopic, 'bot', 'active', 20, 20);
    h.sqlite!.prepare('INSERT INTO bot_session_links (id, bot_id, session_id, role, route_key, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(`link-${secondTopic}`, 'bot-2', secondTopic, 'thread', `dm-thread:${secondMain}:other-root`, 20);
    insertMessage(firstTopic!, { id: 'first-reply', role: 'assistant', content: 'First companion reply', createdAt: 3000, agentMeta: { turnCompleted: true } });
    insertMessage(secondTopic, { id: 'older', role: 'assistant', content: 'Older reply', createdAt: 4000, agentMeta: { turnCompleted: true } });
    insertMessage(secondTopic, { id: 'accepted', role: 'assistant', content: 'Accepted reply', createdAt: 5000,
      agentMeta: { agentMessageId: 'item-50', samplingAttemptPending: { runtimeId: 'finished' }, turnCompleted: true } });
    insertMessage(secondTopic, { id: 'newer', role: 'assistant', content: 'Newer visible reply', createdAt: 6000, agentMeta: { turnCompleted: true } });
    h.sqlite!.prepare('UPDATE bot_profiles SET updated_at = ? WHERE id = ?').run(200, 'bot-1');
    h.sqlite!.prepare('UPDATE bot_profiles SET updated_at = ? WHERE id = ?').run(100, 'bot-2');

    const { assistantSamplingSettlements } = await import('../../../assistantSamplingSettlement.js');
    const persist = await import('../../../messagePersistBroadcaster.desktop.js');
    let accepted = false;
    const pending = vi.spyOn(persist, 'getPendingAssistantSamplingItemIds').mockImplementation(sessionId =>
      sessionId === secondTopic && !accepted ? ['item-50'] : [],
    );
    const listSettlements = assistantSamplingSettlements.list.bind(assistantSamplingSettlements);
    const settlements = vi.spyOn(assistantSamplingSettlements, 'list').mockImplementation(sessionId => {
      const snapshot = listSettlements(sessionId);
      if (sessionId === undefined && !accepted) {
        accepted = true;
        assistantSamplingSettlements.put({ sessionId: secondTopic, persistId: 'accepted', patch: { samplingAttemptPending: false } });
      }
      return snapshot;
    });
    const messageApi = await import('../messages.js');
    const patch = vi.spyOn(messageApi, 'patchMessageAgentMetaWithResult').mockRejectedValue(new Error('transient SQLite failure'));
    try {
      expect(persist.getPendingAssistantSamplingItemIds(secondTopic)).toEqual(['item-50']);
      const firstScan = await invoke('local-db:bots:list', undefined);
      const file = JSON.parse(readFileSync(appSessionState.ownerScopedUserDataPath('bot-read-state.json'), 'utf8'));
      const initialSecond = firstScan.find((profile: { id: string }) => profile.id === 'bot-2');
      const listedTopic = initialSecond.sessions.find((session: { id: string }) => session.id === secondTopic);
      expect(firstScan.filter((profile: { id: string }) => profile.id === 'bot-1' || profile.id === 'bot-2')
        .map((profile: { id: string }) => profile.id)).toEqual(['bot-1', 'bot-2']);
      expect(accepted).toBe(true);
      expect(settlements.mock.calls.filter(([sessionId]) => sessionId === undefined)).toHaveLength(2);
      expect(listSettlements(secondTopic)).toHaveLength(1);
      expect(h.sqlite!.prepare('SELECT client_id FROM messages WHERE session_id = ? ORDER BY created_at').all(secondTopic)
        .map(row => (row as { client_id: string }).client_id))
        .toEqual(['older', 'accepted', 'newer']);
      expect(listedTopic?.lastMessageAt).toBe(6000);
      expect(file.positions[`thread:${secondTopic}`]).toBe(4999);

      patch.mockRestore();
      const listed = await invoke('local-db:bots:list', undefined);
      const second = listed.find((profile: { id: string }) => profile.id === 'bot-2');
      expect(second.sessions.find((session: { id: string }) => session.id === secondTopic)?.unreadCount).toBe(2);
      expect(assistantSamplingSettlements.list(secondTopic)).toEqual([]);
    } finally {
      pending.mockRestore();
      settlements.mockRestore();
      patch.mockRestore();
      for (const entry of assistantSamplingSettlements.list(secondTopic)) assistantSamplingSettlements.acknowledge(entry);
    }
  });

  it.each(['while a later turn runs', 'after the next turn ended'])('holds a topic read at a reply still being confirmed, but not after its lost ending is sealed (%s)', async stage => {
    const { topics: [topic], read, unread } = await topicsFor(`lost-ending-${stage.length}`, 1);
    const id = topic!;
    const write = async (itemId: string, createdAt: number) => {
      const persistId = onAssistantTextEvent(id, { agentMessageId: itemId, text: itemId, isFinal: true, isFullText: true }, null, 'turn')!;
      await drainPersistQueue();
      h.sqlite!.prepare('UPDATE messages SET created_at = ? WHERE client_id = ?').run(createdAt, persistId);
      return persistId;
    };
    const finish = async (persistId: string) => {
      onAssistantSamplingAccepted(id);
      await markAssistantTurnCompleted(id, persistId);
      resetTurnPersistState(id);
      await drainPersistQueue();
    };
    const running = (value: boolean) => h.getSession.mockReturnValue(value ? { isTurnRunning: () => true, compactSession: vi.fn() } : null);
    try {
      noteSessionAgentKind(id, 'codex');
      await finish(await write('first', 2000));
      await write('lost', 3000);
      insertMessage(id, { id: 'notice', role: 'assistant', content: 'Notice', createdAt: 4000, agentMeta: { turnCompleted: true } });
      await expect(read(id, 9000)).resolves.toEqual({ effects: [], lastReadAt: 2999 });

      sealAssistantBlockForLateFinal(id, null);
      consumeLastAssistantPersistId(id);
      const boundary = consumeLastTopLevelAssistantPersistId(id);
      flushOrphanToolResults(id, null);
      await markAssistantTurnFailed(id, boundary);
      resetTurnPersistState(id);

      await finish(await write('answer', 5000));
      expect(await unread()).toEqual([2]);
      if (stage === 'while a later turn runs') {
        running(true);
        await write('unfinished', 6000);
      }
      await expect(read(id, 9000)).resolves.toEqual({ effects: [], lastReadAt: 5000 });
      expect(await unread()).toEqual([0]);
      expect(h.sqlite!.prepare("SELECT json_type(agent_meta, '$.samplingAttemptPending') AS pending FROM messages WHERE session_id = ? AND content LIKE '%lost%'").get(id))
        .toEqual({ pending: 'object' });
    } finally {
      h.getSession.mockReturnValue(null);
      clearSessionPersistState(id);
    }
  });

  it('reads the ledger once per roster and refreshes settlements for each companion with topics', async () => {
    const { topics } = await topicsFor('one-roster-read', 1);
    insertMessage(topics[0]!, { id: 'reply', role: 'assistant', content: 'Reply', createdAt: 2000, agentMeta: { turnCompleted: true } });
    const store = await import('../../../maker-ipc/botReadStateStore');
    const { assistantSamplingSettlements } = await import('../../../assistantSamplingSettlement.js');
    const load = vi.spyOn(store, 'loadBotReadState');
    const list = vi.spyOn(assistantSamplingSettlements, 'list');
    const reads = async () => {
      load.mockClear(); list.mockClear();
      await invoke('local-db:bots:list', undefined);
      return [load.mock.calls.length, list.mock.calls.filter(([sessionId]) => sessionId === undefined).length];
    };
    try {
      expect(await reads()).toEqual([1, 1]);
      await invoke('local-db:bots:create', { id: 'bot-2', name: 'Second', avatar: '🌱', capabilities: { harness: 'pi', model: 'grok-4.5', permissions: 'trusted' } });
      const other = (await invoke('local-db:bots:create-canonical-session', { botId: 'bot-2', expectedCanonicalSessionId: null, expectedProfileVersion: 1 })).canonicalSessionId;
      insertMessage(other, { id: 'other-root', role: 'user', content: { text: 'Root' }, createdAt: 10 });
      await invoke('local-db:bots:dm-thread:ensure', { botId: 'bot-2', rootSessionId: other, rootClientId: 'other-root' });
      expect(await reads()).toEqual([1, 2]);
    } finally { load.mockRestore(); list.mockRestore(); }
  });

  it('does not let a host automatic seed hide replies past a complete window read position', async () => {
    const sessionId = await canonicalFor('bot-1');
    insertMessage(sessionId, { id: 'host-seed-reply', role: 'assistant', content: 'Unread reply', createdAt: 2000 });
    try {
      seedBotReadPositions({ 'bot-1': 3000 });
      expect(await unreadFor('bot-1', { 'bot-1': 1000 })).toBe(1);
      markBotReadPositions({ 'bot-1': 2000 });
      expect(await unreadFor('bot-1', { 'bot-1': 1000 })).toBe(0);
    } finally { pruneHostBotReads({ botIds: [] }); }
  });

  it('keeps a restored topic cursor ahead of a host automatic seed and advances it for a real acknowledgement', async () => {
    const { main, row, read } = await topicsFor('restored-topic-cursor', 0);
    const id = 'restored-topic-cursor-topic';
    insertMessage(main, { id: 'restored-topic-root', role: 'user', content: 'Root', createdAt: 10 });
    h.sqlite!.prepare('INSERT INTO sessions (id, title, source, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, id, 'bot', 'active', 20, 20);
    h.sqlite!.prepare('INSERT INTO bot_session_links (id, bot_id, session_id, role, route_key, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(`link-${id}`, 'bot-1', id, 'thread', `dm-thread:${main}:restored-topic-root`, 20);
    insertMessage(id, { id: 'reply', role: 'assistant', content: 'Unread reply', createdAt: 2000, agentMeta: { turnCompleted: true } });

    await invoke('local-db:bots:list', undefined);
    const readStateFile = appSessionState.ownerScopedUserDataPath('bot-read-state.json');
    const afterAutomaticSeed = JSON.parse(readFileSync(readStateFile, 'utf8'));
    expect(afterAutomaticSeed.positions[`thread:${id}`]).toBe(2000);
    expect(afterAutomaticSeed.acknowledgedPositions[`thread:${id}`]).toBeUndefined();

    const [restored] = await invoke('local-db:bots:list', { lastReadAtByBotId: { [`thread:${id}`]: 1000 } });
    expect(restored.sessions.find((session: { id: string }) => session.id === id)?.unreadCount).toBe(1);

    applyBotReadStateUpdate({ seed: { [`thread:${id}`]: 1000 } });
    const restoredState = JSON.parse(readFileSync(readStateFile, 'utf8'));
    expect(restoredState.positions[`thread:${id}`]).toBe(1000);
    expect(restoredState.acknowledgedPositions[`thread:${id}`]).toBeUndefined();
    expect(await row()).toMatchObject({ topicUnreadCount: 1 });
    await expect(read(id, 1000)).resolves.toEqual({ effects: [], lastReadAt: 1000 });
    expect(await row()).toMatchObject({ topicUnreadCount: 1 });

    markBotReadPositions({ [`thread:${id}`]: 2500 });
    applyBotReadStateUpdate({ seed: { [`thread:${id}`]: 1000 } });
    const afterStaleRestore = JSON.parse(readFileSync(readStateFile, 'utf8'));
    expect(afterStaleRestore.positions[`thread:${id}`]).toBe(2500);
    expect(afterStaleRestore.acknowledgedPositions[`thread:${id}`]).toBe(2500);
    expect(await row()).toMatchObject({ topicUnreadCount: 0 });
    const [acknowledged] = await invoke('local-db:bots:list', { lastReadAtByBotId: { [`thread:${id}`]: 1000 } });
    expect(acknowledged.sessions.find((session: { id: string }) => session.id === id)?.unreadCount).toBe(0);
  });

  it('remote reply watermark ignores user activity and private timeline traces', async () => {
    const sessionId = await canonicalFor('bot-1');
    insertMessage(sessionId, { id: 'reply', role: 'assistant', content: 'Visible result', createdAt: 1000 });
    insertMessage(sessionId, { id: 'user', role: 'user', content: 'Another question', createdAt: 2000 });
    insertMessage(sessionId, { id: 'private', role: 'assistant', content: 'Private result', createdAt: 3000, agentMeta: { botPrivateReply: true } });
    insertMessage(sessionId, { id: 'trace', role: 'assistant', content: 'Private trace', createdAt: 4000, agentMeta: { botDirectMessage: { v: 1 } } });
    insertMessage(sessionId, { id: 'rewound', role: 'assistant', content: 'Rewound', createdAt: 5000, rewindAt: 6000 });
    const remote = await getBotRemoteResourceSource('bot-1');
    expect(remote.lastReplyAt).toBe(1000);
    expect(remote.lastMessagePreview).toBe('Another question');
    h.sqlite!.prepare('UPDATE sessions SET cleared_at = 6000 WHERE id = ?').run(sessionId);
    expect((await getBotRemoteResourceSource('bot-1')).lastReplyAt).toBe(0);
  });

  it('keeps hidden coordination inputs and actions out of unread and preview after history reload', async () => {
    const sessionId = await canonicalFor('bot-1');
    insertMessage(sessionId, { id: 'result', role: 'assistant', content: 'Visible final result', createdAt: 1000 });
    insertMessage(sessionId, { id: 'coordination', role: 'user', content: '[UI_ACTION_TRIGGER]File ownership agreement', createdAt: 2000,
      agentMeta: { origin: { kind: 'session', senderSessionId: 'child' }, botTaskCoordinationInput: { delegationId: 'task', senderSessionId: 'child', runSequence: 1 } } });
    insertMessage(sessionId, { id: 'audit-tool', role: 'tool_use', content: { toolName: 'read', input: {} }, createdAt: 3000 });
    expect(await unreadFor('bot-1', { 'bot-1': 1500 })).toBe(0);
    const resource = await getBotRemoteResourceSource('bot-1');
    expect(resource.lastReplyAt).toBe(1000);
    expect(resource.lastMessagePreview).toBe('Visible final result');
    insertMessage(sessionId, { id: 'next-result', role: 'assistant', content: 'Requested update', createdAt: 4000 });
    expect(await unreadFor('bot-1', { 'bot-1': 1500 })).toBe(1);
  });

  it.each([false, true])('does not count failed welcome sampling attempts (running=%s)', async (running) => {
    const sessionId = await canonicalFor('bot-1');
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      insertMessage(sessionId, {
        id: `failed-opening-${attempt}`, role: 'assistant', content: `你好，我是 Cindy。尝试 ${attempt}`,
        createdAt: 2000 + attempt,
        agentMeta: {
          assistantPhase: 'final_answer', turnCompleted: false, turnCostUsd: 0.01,
          failedSamplingAttempt: { threadId: 'native-thread', turnId: 'welcome-turn', attempt, itemId: `failed-${attempt}` },
        },
      });
    }
    insertMessage(sessionId, {
      id: 'successful-opening', role: 'assistant', content: '你好，我是 Cindy。', createdAt: 3000,
      agentMeta: { assistantPhase: 'final_answer', turnCompleted: true },
    });
    h.getSession.mockReturnValue(running ? { isTurnRunning: () => true, compactSession: vi.fn() } : null);
    expect(await unreadFor('bot-1', { 'bot-1': 1000 })).toBe(1);
  });

  it('keeps failed sampling output out of local previews and remote reply watermarks', async () => {
    const sessionId = await canonicalFor('bot-1');
    insertMessage(sessionId, {
      id: 'answer', role: 'assistant', content: 'Accepted reply', createdAt: 2000,
      agentMeta: { turnCompleted: true },
    });
    for (let attempt = 1; attempt <= 105; attempt += 1) {
      insertMessage(sessionId, {
        id: `failed-${attempt}`, role: 'assistant', content: 'Incomplete replacement', createdAt: 3000 + attempt,
        agentMeta: { failedSamplingAttempt: { threadId: 'native-thread', turnId: 'next-turn', attempt, itemId: `failed-${attempt}` } },
      });
    }
    expect(await unreadFor('bot-1', { 'bot-1': 1000 })).toBe(1);
    expect(await unreadFor('bot-1', { 'bot-1': 2000 })).toBe(0);
    expect(await invoke('local-db:bots:get', 'bot-1')).toMatchObject({
      lastMessagePreview: 'Accepted reply', lastMessageAt: 2000,
    });
    expect(await getBotRemoteResourceSource('bot-1')).toMatchObject({
      lastMessagePreview: 'Accepted reply', lastReplyAt: 2000,
    });
  });

  it.each([true, { runtimeId: 'retired-runtime' }])('does not promote orphaned pending replies after close (%j)', async samplingAttemptPending => {
    const sessionId = await canonicalFor('bot-1');
    insertMessage(sessionId, { id: 'accepted', role: 'assistant', content: 'Accepted reply', createdAt: 2000,
      agentMeta: { samplingAttemptPending: false, turnCompleted: true } });
    for (let index = 0; index < 105; index++) insertMessage(sessionId, {
      id: `orphan-${index}`, role: 'assistant', content: 'Unconfirmed prose', createdAt: 3000 + index,
      agentMeta: { samplingAttemptPending, turnCompleted: true, turnCostUsd: 0.01 },
    });
    h.getSession.mockReturnValue(null);
    expect(await unreadFor('bot-1', { 'bot-1': 1000 })).toBe(1);
    expect(await unreadFor('bot-1', { 'bot-1': 2000 })).toBe(0);
    expect(await invoke('local-db:bots:get', 'bot-1')).toMatchObject({
      lastMessagePreview: 'Accepted reply', lastMessageAt: 2000,
    });
    expect(await getBotRemoteResourceSource('bot-1')).toMatchObject({
      lastMessagePreview: 'Accepted reply', lastReplyAt: 2000,
    });
  });

  it.each(['local', 'remote'])('recovers an accepted intent through %s projection without creating a cloud host', async projection => {
    const sessionId = await canonicalFor('bot-1');
    insertMessage(sessionId, { id: 'accepted-pending', role: 'assistant', content: 'Accepted after close', createdAt: 2000,
      agentMeta: { samplingAttemptPending: { runtimeId: 'old-runtime' }, turnCompleted: true } });
    const { assistantSamplingSettlements } = await import('../../../assistantSamplingSettlement.js');
    assistantSamplingSettlements.put({ sessionId, persistId: 'accepted-pending', patch: { samplingAttemptPending: false } });
    const { clearSessionPersistState } = await import('../../../messagePersistBroadcaster.desktop.js');
    clearSessionPersistState(sessionId);
    h.getSession.mockReturnValue(null);
    if (projection === 'local') {
      expect(await unreadFor('bot-1', { 'bot-1': 1000 })).toBe(1);
      expect(await invoke('local-db:bots:get', 'bot-1')).toMatchObject({ lastMessagePreview: 'Accepted after close', lastMessageAt: 2000 });
    } else {
      expect(await getBotRemoteResourceSource('bot-1')).toMatchObject({ lastMessagePreview: 'Accepted after close', lastReplyAt: 2000 });
    }
    expect(assistantSamplingSettlements.list(sessionId)).toEqual([]);
  });

  it('counts only replies that landed after the read position', async () => {
    const sessionId = await canonicalFor('bot-1');
    insertMessage(sessionId, {
      id: 'm1',
      role: 'assistant',
      content: 'Already seen',
      createdAt: 1_000,
    });
    insertMessage(sessionId, {
      id: 'm2',
      role: 'assistant',
      content: 'New one',
      createdAt: 3_000,
    });
    insertMessage(sessionId, {
      id: 'm3',
      role: 'assistant',
      content: 'New two',
      createdAt: 4_000,
    });

    expect(await unreadFor('bot-1', { 'bot-1': 2_000 })).toBe(2);
    expect(await unreadFor('bot-1', { 'bot-1': 4_000 })).toBe(0);
  });

  it.each([
    { parentUuid: 'toolu_child', internal: true },
    { parentUuid: 'call_child', internal: true },
    { parentUuid: 'Task_x1', internal: true },
    { parentUuid: 'chatcmpl-tool-child', internal: true },
    { parentUuid: '4f1c9a7e-3b2d-4c8a-9e5f-1a2b3c4d5e6f', internal: false },
    { parentUuid: 'preceding-user-uuid', internal: false },
  ])('keeps persisted parent $parentUuid consistent across list projections', async ({ parentUuid, internal }) => {
    const sessionId = await canonicalFor('bot-1');
    insertMessage(sessionId, { id: 'read-reply', role: 'assistant', content: 'Already read', createdAt: 1000 });
    insertMessage(sessionId, { id: 'parented-reply', role: 'assistant', content: 'Later reply', createdAt: 2000,
      agentMeta: { parentUuid, turnCompleted: true } });
    const expected = { lastMessagePreview: internal ? 'Already read' : 'Later reply', lastMessageAt: internal ? 1000 : 2000 };
    const rows = await invoke('local-db:bots:list', { lastReadAtByBotId: { 'bot-1': 1500 } }) as Array<{ id: string }>;
    expect(rows.find(row => row.id === 'bot-1')).toMatchObject({ ...expected, unreadCount: internal ? 0 : 1 });
    expect(await invoke('local-db:bots:get', 'bot-1')).toMatchObject(expected);
    expect(await getBotRemoteResourceSource('bot-1')).toMatchObject({ ...expected, lastReplyAt: expected.lastMessageAt });
  });

  it('excludes commentary, pre-tool narration, empty and private rows from both badges and remote reply watermarks', async () => {
    const sessionId = await canonicalFor('bot-1');
    insertMessage(sessionId, { id: 'progress', role: 'assistant', content: 'Checking', createdAt: 2000 });
    insertMessage(sessionId, { id: 'tool', role: 'tool_use', content: { name: 'Read' }, createdAt: 2100 });
    insertMessage(sessionId, { id: 'answer', role: 'assistant', content: 'Result', agentMeta: { turnCompleted: true }, createdAt: 3000 });
    insertMessage(sessionId, { id: 'commentary', role: 'assistant', content: 'Working', agentMeta: { assistantPhase: 'commentary' }, createdAt: 4000 });
    insertMessage(sessionId, { id: 'child', role: 'assistant', content: 'Tool child', agentMeta: { parentToolUseId: 'tool-1' }, createdAt: 5000 });
    for (let i = 0; i < 105; i++) insertMessage(sessionId, { id: `empty-${i}`, role: 'assistant', content: '', createdAt: 6000 + i });
    expect(await unreadFor('bot-1', { 'bot-1': 1000 })).toBe(1);
    expect((await getBotRemoteResourceSource('bot-1')).lastReplyAt).toBe(3000);
    expect(await unreadFor('bot-1', { 'bot-1': 3000 })).toBe(0);
  });

  it.each([
    { turnCompleted: true },
    { turnUsageDetails: { totalTokens: 12 } },
    { turnMoney: { amount: 0.01, currency: 'USD' } },
    { turnCostUsd: 0.01 },
  ])('retains a completed visible reply before continuation tools (%j)', async (seal) => {
    const sessionId = await canonicalFor('bot-1');
    insertMessage(sessionId, { id: 'reply', role: 'assistant', content: 'Completed reply', agentMeta: seal, createdAt: 2000 });
    insertMessage(sessionId, { id: 'tool', role: 'tool_use', content: { name: 'Read' }, createdAt: 2100 });
    expect(await unreadFor('bot-1', { 'bot-1': 1000 })).toBe(1);
    const remote = await getBotRemoteResourceSource('bot-1');
    expect(remote.lastReplyAt).toBe(2000);
    expect(remote.lastMessagePreview).toBe('Completed reply');
    expect(await unreadFor('bot-1', { 'bot-1': 2000 })).toBe(0);
  });

  it.each(['later turns', 'single long tool turn'] as const)('bounds message reads through %s without losing replies behind empty rows', async (history) => {
    const sessionId = await canonicalFor('bot-1');
    insertMessage(sessionId, { id: 'root', role: 'user', content: '', createdAt: 1 });
    const thread = await invoke('local-db:bots:dm-thread:ensure', {
      botId: 'bot-1', rootSessionId: sessionId, rootClientId: 'root',
    });
    expect(thread.ok).toBe(true);
    h.sqlite!.transaction(() => {
      for (const id of [sessionId, thread.sessionId]) {
        if (history === 'later turns') {
          for (let i = 0; i < 100; i++) {
            insertMessage(id, { id: `${id}-user-${i}`, role: 'user', content: '', createdAt: 1000 + i * 2 });
            insertMessage(id, { id: `${id}-reply-${i}`, role: 'assistant', content: `Reply ${i}`, createdAt: 1001 + i * 2 });
          }
          for (let i = 0; i < 7500; i++) {
            insertMessage(id, { id: `${id}-tool-${i}`, role: 'tool_use', content: {}, createdAt: 2000 + i });
          }
        } else {
          for (let i = 0; i < 3800; i++) {
            insertMessage(id, { id: `${id}-narration-${i}`, role: 'assistant', content: 'Checking', createdAt: 1000 + i * 2 });
            insertMessage(id, { id: `${id}-tool-${i}`, role: 'tool_use', content: {}, createdAt: 1001 + i * 2 });
          }
          insertMessage(id, { id: `${id}-final`, role: 'assistant', content: 'Done', createdAt: 9000, agentMeta: { turnCompleted: true } });
        }
        for (let i = 0; i < 105; i++) {
          insertMessage(id, { id: `${id}-empty-${i}`, role: 'assistant', content: '', createdAt: 10000 + i });
        }
      }
    })();

    const messageCount = h.sqlite!.prepare('SELECT COUNT(*) FROM messages').pluck().get() as number;
    let roleReads = 0;
    h.sqlite!.function('count_message_role', (role) => {
      if (++roleReads > messageCount * 20) throw new Error('Message read budget exceeded');
      return role;
    });
    h.sqlite!.exec(`CREATE TEMP VIEW messages AS SELECT
      rowid, id, client_id, session_id, count_message_role(role) AS role, content,
      tool_use_id, agent_meta, agent_kind, created_at, rewind_at FROM main.messages`);
    h.db = drizzle(h.sqlite!, { logger: { logQuery() { roleReads = 0; } } });
    const preview = history === 'later turns' ? 'Reply 98' : 'Done';
    const replyAt = history === 'later turns' ? 1197 : 9000;
    const replyCount = history === 'later turns' ? 99 : 1;
    const [local] = await invoke('local-db:bots:list', { lastReadAtByBotId: { 'bot-1': 1 } });
    expect(local).toMatchObject({ lastMessagePreview: preview, lastMessageAt: replyAt, unreadCount: replyCount });
    expect(await invoke('local-db:bots:get', 'bot-1')).toMatchObject({ lastMessagePreview: preview, lastMessageAt: replyAt });
    expect(await getBotRemoteResourceSource('bot-1')).toMatchObject({ lastMessagePreview: preview, lastReplyAt: replyAt });
    expect(await invoke('local-db:bots:dm-thread:list', { botId: 'bot-1', rootSessionId: sessionId }))
      .toEqual([expect.objectContaining({ sessionId: thread.sessionId, replyCount, lastReplyAt: replyAt, lastAssistantAt: replyAt })]);
  });

  it.each([
    { label: 'next input before tool', inputAt: 2000, toolAt: 2001, visible: true },
    { label: 'next input tied with tool', inputAt: 2000, toolAt: 2000, visible: false },
    { label: 'input tied with reply', inputAt: 1000, toolAt: 2000, visible: false },
    { label: 'tool tied with reply', inputAt: 2000, toolAt: 1000, visible: true },
    { label: 'rewound input', inputAt: 2000, toolAt: 3000, rewindAt: 4000, visible: false },
    { label: 'auto-resume input', inputAt: 2000, toolAt: 3000, agentMeta: { autoResume: true }, visible: false },
    { label: 'steer input', inputAt: 2000, toolAt: 3000, agentMeta: { delivery: 'steer' }, visible: false },
    { label: 'rewound tool', inputAt: 3000, toolAt: 2000, toolRewindAt: 4000, visible: true },
  ])('preserves reply visibility at the turn boundary: $label', async ({ inputAt, toolAt, rewindAt, agentMeta, toolRewindAt, visible }) => {
    const sessionId = await canonicalFor('bot-1');
    insertMessage(sessionId, { id: 'reply', role: 'assistant', content: 'Reply', createdAt: 1000 });
    insertMessage(sessionId, { id: 'input', role: 'user', content: '', createdAt: inputAt, rewindAt, agentMeta });
    insertMessage(sessionId, { id: 'tool', role: 'tool_use', content: {}, createdAt: toolAt, rewindAt: toolRewindAt });
    expect(await unreadFor('bot-1', { 'bot-1': 1 })).toBe(visible ? 1 : 0);
    expect(await getBotRemoteResourceSource('bot-1')).toMatchObject({
      lastMessagePreview: visible ? 'Reply' : null,
      lastReplyAt: visible ? 1000 : 0,
    });
  });

  it('reports zero when the caller has no read position for that Bot', async () => {
    const sessionId = await canonicalFor('bot-1');
    insertMessage(sessionId, {
      id: 'm1',
      role: 'assistant',
      content: 'Backlog that must not light up the list',
      createdAt: 1_000,
    });

    expect(await unreadFor('bot-1')).toBe(0);
    expect(await unreadFor('bot-1', {})).toBe(0);
    expect(await unreadFor('bot-1', { 'bot-1': Number.NaN as unknown as number })).toBe(0);
    expect(await unreadFor('bot-1', { 'bot-1': -1 })).toBe(0);
  });

  it('never counts user sends, internal Bot messages, rewound rows, or auto-resume prompts', async () => {
    const sessionId = await canonicalFor('bot-1');
    insertMessage(sessionId, {
      id: 'm1',
      role: 'user',
      content: { text: 'My own message' },
      createdAt: 2_000,
    });
    insertMessage(sessionId, {
      id: 'm2',
      role: 'assistant',
      content: 'Rolled back by rewind',
      createdAt: 3_000,
      rewindAt: 3_500,
    });
    insertMessage(sessionId, {
      id: 'm3',
      role: 'assistant',
      content: 'Auto resume noise',
      createdAt: 4_000,
      agentMeta: { autoResume: true },
    });
    insertMessage(sessionId, {
      id: 'm4',
      role: 'assistant',
      content: '',
      agentMeta: {
        botDirectMessage: {
          v: 1,
          threadId: 'thread-1',
          direction: 'received',
        },
      },
      createdAt: 4_500,
    });
    insertMessage(sessionId, {
      id: 'm5',
      role: 'tool_use',
      content: { name: 'Bash', input: {} },
      createdAt: 5_000,
    });

    insertMessage(sessionId, {
      id: 'private-reply', role: 'assistant', content: 'Acknowledged my teammate',
      agentMeta: { botPrivateReply: true }, createdAt: 5_500,
    });

    expect(await unreadFor('bot-1', { 'bot-1': 1_000 })).toBe(0);

    insertMessage(sessionId, {
      id: 'm6',
      role: 'assistant',
      content: 'The one real reply',
      createdAt: 6_000,
    });
    expect(await unreadFor('bot-1', { 'bot-1': 1_000 })).toBe(1);
  });

  it('honours the /clear boundary even when the read position is older', async () => {
    const sessionId = await canonicalFor('bot-1');
    insertMessage(sessionId, {
      id: 'm1',
      role: 'assistant',
      content: 'Before clear',
      createdAt: 2_000,
    });
    h.sqlite!.prepare('UPDATE sessions SET cleared_at = 2500 WHERE id = ?').run(sessionId);

    expect(await unreadFor('bot-1', { 'bot-1': 1_000 })).toBe(0);

    insertMessage(sessionId, {
      id: 'm2',
      role: 'assistant',
      content: 'After clear',
      createdAt: 3_000,
    });
    expect(await unreadFor('bot-1', { 'bot-1': 1_000 })).toBe(1);
  });

  it('never leaks one Bot unread count into another Bot row', async () => {
    await invoke('local-db:bots:create', { id: 'bot-2', name: 'Research Bot' });
    const first = await canonicalFor('bot-1');
    const second = await canonicalFor('bot-2');
    insertMessage(first, { id: 'm1', role: 'assistant', content: 'One', createdAt: 2_000 });
    insertMessage(second, { id: 'm2', role: 'assistant', content: 'Two', createdAt: 2_000 });
    insertMessage(second, { id: 'm3', role: 'assistant', content: 'Three', createdAt: 3_000 });

    const readState = { 'bot-1': 1_000, 'bot-2': 1_000 };
    expect(await unreadFor('bot-1', readState)).toBe(1);
    expect(await unreadFor('bot-2', readState)).toBe(2);
    expect(await unreadFor('bot-2', { 'bot-1': 9_000 })).toBe(0);
  });

  it.each(['thread', 'unread', 'latest'])('lets queued callbacks run during a bot preview scan (%s)', async mode => {
    const rootSessionId = await canonicalFor('bot-1');
    const body = { botId: 'bot-1', rootSessionId };
    let sessionId = rootSessionId;
    if (mode === 'thread') {
      insertMessage(rootSessionId, { id: 'root', role: 'user', content: 'Root', createdAt: 1 });
      sessionId = (await invoke('local-db:bots:dm-thread:ensure', { ...body, rootClientId: 'root' })).sessionId;
    }
    const size = mode === 'thread' ? 500 : 100;
    for (let i = 0; i < size; i++) {
      insertMessage(sessionId, {
        id: `m${i}`, role: 'assistant', createdAt: 2000 + i,
        content: mode === 'latest' && i > 0 ? `<!-- hidden ${i} -->` : `**${mode} reply ${i}**`,
      });
    }
    const render = previews.markdownPreviewText;
    let formatted = 0;
    let atCallback = 0;
    const spy = vi.spyOn(previews, 'markdownPreviewText').mockImplementation((text, options) => {
      if (++formatted === 10) setImmediate(() => { atCallback = formatted; });
      return render(text, options);
    });
    try {
      if (mode === 'thread') {
        expect(await invoke('local-db:bots:dm-thread:list', body))
          .toMatchObject([{ sessionId, replyCount: 500, lastReplyAt: 2499, lastAssistantAt: 2499 }]);
      } else if (mode === 'unread') {
        expect(await unreadFor('bot-1', { 'bot-1': 1000 })).toBe(100);
      } else {
        expect(await invoke('local-db:bots:list', undefined))
          .toMatchObject([{ lastMessagePreview: 'latest reply 0', lastMessageAt: 2000 }]);
      }
      expect(atCallback).toBeGreaterThan(0);
      expect(atCallback).toBeLessThan(formatted);
    } finally {
      spy.mockRestore();
    }
  });

  it('does not recount older replies when an empty assistant message arrives mid-scan', async () => {
    const sessionId = await canonicalFor('bot-1');
    for (let i = 0; i < 100; i++) {
      insertMessage(sessionId, {
        id: `unread-insert-${i}`, role: 'assistant', createdAt: 2000 + i,
        content: i === 19 || i === 28 ? `<!-- unread insert hidden ${i} -->` : `Unread insert reply ${i}`,
      });
    }
    const render = previews.markdownPreviewText;
    let formatted = 0;
    let inserted = false;
    const spy = vi.spyOn(previews, 'markdownPreviewText').mockImplementation((text, options) => {
      if (++formatted === 10) {
        setImmediate(() => {
          insertMessage(sessionId, { id: 'unread-insert-late', role: 'assistant', content: '', createdAt: 3000 });
          inserted = true;
        });
      }
      return render(text, options);
    });
    try {
      expect(await unreadFor('bot-1', { 'bot-1': 1000 })).toBe(98);
      expect(inserted).toBe(true);
      expect(await unreadFor('bot-1', { 'bot-1': 1000 })).toBe(98);
    } finally {
      spy.mockRestore();
    }
  });

  it('does not skip the oldest reply when the newest hidden row is rewound mid-scan', async () => {
    const sessionId = await canonicalFor('bot-1');
    for (let i = 0; i < 101; i++) {
      insertMessage(sessionId, {
        id: `unread-rewind-${i}`, role: 'assistant', createdAt: 2000 + i,
        content: i === 100 || i === 19 || i === 28 ? `<!-- unread rewind hidden ${i} -->` : `Unread rewind reply ${i}`,
      });
    }
    const render = previews.markdownPreviewText;
    let formatted = 0;
    let rewound = false;
    const spy = vi.spyOn(previews, 'markdownPreviewText').mockImplementation((text, options) => {
      if (++formatted === 10) {
        setImmediate(() => {
          h.sqlite!.prepare('UPDATE messages SET rewind_at = 3000 WHERE id = ?').run('unread-rewind-100');
          rewound = true;
        });
      }
      return render(text, options);
    });
    try {
      expect(await unreadFor('bot-1', { 'bot-1': 1000 })).toBe(98);
      expect(rewound).toBe(true);
      expect(await unreadFor('bot-1', { 'bot-1': 1000 })).toBe(98);
    } finally {
      spy.mockRestore();
    }
  });

  it('stops counting at the badge cap instead of scanning the whole task', async () => {
    const sessionId = await canonicalFor('bot-1');
    for (let index = 0; index < 150; index += 1) {
      insertMessage(sessionId, {
        id: `m${index}`,
        role: 'assistant',
        content: `Reply ${index}`,
        createdAt: 2_000 + index,
      });
    }

    expect(await unreadFor('bot-1', { 'bot-1': 1_000 })).toBe(100);
  });

  it('keeps unread accounting out of the device-link projection', async () => {
    const sessionId = await canonicalFor('bot-1');
    insertMessage(sessionId, { id: 'm1', role: 'assistant', content: 'Local', createdAt: 2_000 });

    const remote = (await runDeviceLinkInvokeContext(
      { controllerDeviceId: 'mobile-1', channel: 'local-db:bots:list' },
      () => h.handlers.get('local-db:bots:list')!({}, { lastReadAtByBotId: { 'bot-1': 1_000 } }),
    )) as Array<Record<string, unknown>>;

    expect(remote[0]).not.toHaveProperty('unreadCount');
    expect(remote[0]).not.toHaveProperty('lastMessageRole');
  });
});

describe('Bot avatar sentinel persistence', () => {
  it('accepts the official and preset sentinels on create and update', async () => {
    await invoke('local-db:bots:create', {
      id: 'bot-official',
      name: 'Cindy',
      avatar: 'cindy://avatar/official',
      avatarColor: 'graphite',
    });
    expect(await invoke('local-db:bots:get', 'bot-official')).toMatchObject({
      avatar: 'cindy://avatar/official',
    });

    await invoke('local-db:bots:create', {
      id: 'bot-preset',
      name: 'Sora',
      avatar: 'cindy://avatar/preset/whitecat',
      avatarColor: 'teal',
    });
    expect(await invoke('local-db:bots:get', 'bot-preset')).toMatchObject({
      avatar: 'cindy://avatar/preset/whitecat',
    });

    await invoke('local-db:bots:update', {
      id: 'bot-preset',
      avatar: 'cindy://avatar/preset/melody',
    });
    expect(await invoke('local-db:bots:get', 'bot-preset')).toMatchObject({
      avatar: 'cindy://avatar/preset/melody',
    });
  });

  it('still refuses an avatar long enough to smuggle a URL or a blob', async () => {
    await expect(
      invoke('local-db:bots:create', {
        id: 'bot-long-avatar',
        name: 'Overlong',
        avatar: `https://example.com/${'a'.repeat(200)}.png`,
      }),
    ).rejects.toThrow();
  });

  it('refuses short local paths, data URIs and multi-grapheme text', async () => {
    for (const avatar of ['/tmp/a.png', 'C:\\a.png', 'data:image/png;base64,AA==', 'AB']) {
      await expect(
        invoke('local-db:bots:create', {
          id: `bot-invalid-${avatar.length}`,
          name: 'Invalid avatar',
          avatar,
        }),
      ).rejects.toThrow('avatar 只能是一个表情');
    }
  });

  it('rejects a stale avatar on a versioned edit even when the requested avatar already matches', async () => {
    const before = await invoke('local-db:bots:get', 'bot-1');
    for (const avatar of ['🦊', before.avatar]) {
      await expect(updateStoredBotProfile({
        id: before.id, avatar, expectedAvatar: '🐼', name: 'Stale name', capabilities: { memory: false },
      }, before.currentVersion)).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    }
    expect(await invoke('local-db:bots:get', before.id)).toMatchObject({
      avatar: before.avatar, name: before.name, currentVersion: before.currentVersion, capabilities: before.capabilities,
    });
  });

  it('checks the avatar again at commit when a concurrent edit leaves the version unchanged', async () => {
    const before = await invoke('local-db:bots:get', 'bot-1');
    await expect(updateStoredBotProfile({
      id: before.id, avatar: '🦊', expectedAvatar: before.avatar, description: 'Stale description',
    }, before.currentVersion, async () => {
      await updateStoredBotProfile({ id: before.id, avatar: '🚀' }, before.currentVersion);
    })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(await invoke('local-db:bots:get', before.id)).toMatchObject({
      avatar: '🚀', description: before.description, currentVersion: before.currentVersion,
    });
    await expect(updateStoredBotProfile({
      id: before.id, avatar: '🦊', expectedAvatar: ' 🚀 ',
    }, before.currentVersion)).resolves.toMatchObject({ avatar: '🦊', currentVersion: before.currentVersion });
  });

  it('ignores a stale full-form autosave instead of rolling back a newer avatar', async () => {
    await invoke('local-db:bots:update', {
      id: 'bot-1',
      avatar: '🚀',
      expectedAvatar: '🤖',
    });
    await invoke('local-db:bots:update', {
      id: 'bot-1',
      avatar: '🤖',
      expectedAvatar: 'cindy://avatar/official',
      description: 'This non-avatar field still saves',
    });

    expect(await invoke('local-db:bots:get', 'bot-1')).toMatchObject({
      avatar: '🚀',
      description: 'This non-avatar field still saves',
    });
  });
});

describe('Teammate task delivery and group lane messages', () => {
  const PROVIDER = 'localstub';

  async function seedPair(capabilities: Record<string, unknown> = {}): Promise<void> {
    const base = {
      harness: 'pi',
      model: 'grok-4.5',
      permissions: 'trusted',
      providerId: PROVIDER,
      effort: 'high',
      fastMode: true,
      ...capabilities,
    };
    await invoke('local-db:bots:create', { id: 'bot-a', name: '发起方伙伴', capabilities: base });
    await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-a',
      expectedCanonicalSessionId: null,
      expectedProfileVersion: 1,
    });
  }

  function seedGroupLane(id = 'group-lane', route = 'group:fixture:access:owner:2') {
    h.sqlite!.prepare(`INSERT INTO sessions (id, source, status, working_dir, model, agent_kind, provider_id, permission_mode, created_at, updated_at)
      SELECT ?, source, status, working_dir, model, agent_kind, provider_id, permission_mode, created_at, updated_at FROM sessions WHERE id='session-1'`).run(id);
    h.sqlite!.prepare(`INSERT INTO bot_session_links (id, bot_id, session_id, profile_version, role, route_key, created_at)
      VALUES (?, 'bot-a', ?, 1, 'group', ?, 1)`).run(`${id}-link`, id, route);
  }

  it('projects the owning group of each hidden group lane so entries can return to that group', async () => {
    await seedPair();
    seedGroupLane('group-lane', 'group:fixture:access:owner:2');
    seedGroupLane('group-plan', 'group:fixture:plan:plan-1');
    const profile = await invoke('local-db:bots:get', 'bot-a') as { sessions: Array<Record<string, unknown>> };
    const byId = new Map(profile.sessions.map((session) => [session.id, session]));
    expect(byId.get('group-lane')).toMatchObject({ kind: 'group', role: 'group', groupId: 'fixture' });
    expect(byId.get('group-plan')).toMatchObject({ kind: 'group', role: 'group', groupId: 'fixture' });
    expect(byId.get('session-1')).toMatchObject({ kind: 'chat', role: 'canonical' });
    expect(byId.get('session-1')).not.toHaveProperty('groupId');
  });

  it('keeps old background tasks readable and still opened by their teammate', async () => {
    await seedPair(); seedGroupLane();
    for (const id of ['child-done', 'child-running']) {
      h.sqlite!.prepare("INSERT INTO sessions (id, source, status, title, created_at, updated_at) VALUES (?, 'desktop', 'active', ?, 1, 1)")
        .run(id, `Title ${id}`);
    }
    const insert = h.sqlite!.prepare(`INSERT INTO bot_delegations (id, requesting_bot_id, parent_session_id, child_session_id,
      objective, permission_snapshot_json, status, output_artifacts_json, pending_interaction_json, last_error, created_at, updated_at)
      VALUES (?, 'bot-a', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    insert.run('done', 'session-1', 'child-done', 'Write the report', '{}', 'failed',
      JSON.stringify([{ path: 'report.md', absolutePath: '/work/report.md', status: 'added' }]), null, 'TIMEOUT: too slow', 2, 2);
    insert.run('running', 'group-lane', 'child-running', 'Group work', JSON.stringify({ groupOriginRoute: 'group:fixture:access:owner:2' }),
      'waiting', '[]', JSON.stringify({ requestId: 'r', kind: 'permission', summary: 'Approve', raisedAt: 1 }), null, 1, 1);

    const main = await listBotDelegationHistory('session-1');
    expect(main).toMatchObject({ ok: true, delegations: [
      { id: 'done', title: 'Title child-done', status: 'timed-out', targetBotName: 'Cindy',
        artifacts: [{ path: 'report.md', absolutePath: '/work/report.md', status: 'added' }] },
      { id: 'running', status: 'waiting', pendingInteraction: null },
    ] });
    expect(await listBotDelegationHistory('group-lane')).toMatchObject({ ok: true, delegations: [{ id: 'running' }] });
    expect(await listBotDelegationHistory('child-done')).toMatchObject({ ok: false, errorCode: 'NOT_A_BOT_SESSION' });
    expect(await readBotResponsibilityScope(h.userDataDir, 'bot-a')).toEqual({
      sessionIds: ['child-done', 'child-running'], delegatedSessionIds: ['child-done', 'child-running'],
    });
  });

  it.each([true, false])('counts an explicit group private send with subsequent tools (canonical running=%s)', async running => {
    await seedPair(); seedGroupLane();
    const release = registerGroupToolAuthority('group-lane', { botId: 'bot-a', mode: 'owner',
      sourceGroup: { groupId: 'fixture', name: 'Fixture group' }, isCurrent: () => true, validate: async () => {} });
    const service = createBotDirectMessageService({});
    try {
      h.getSession.mockReturnValue({ isTurnRunning: () => running, compactSession: vi.fn() });
      const sent = await service.sendToUser({ callerSessionId: 'group-lane', message: 'Explicit private reply', idempotencyKey: 'visible-private-fixture' });
      if (!sent.ok) throw new Error(sent.message);
      const row = h.sqlite!.prepare('SELECT created_at AS createdAt, agent_meta AS meta FROM messages WHERE id=?').get(sent.messageId) as { createdAt: number; meta: string };
      expect(JSON.parse(row.meta).turnCompleted).toBeUndefined();
      await createMessage(sent.targetSessionId, { clientId: 'later-progress', role: 'assistant', content: 'Private turn still working', createdAt: row.createdAt + 1 });
      await createMessage(sent.targetSessionId, { clientId: 'later-tool', role: 'tool_use', content: { name: 'Read' }, createdAt: row.createdAt + 2 });
      const list = async (lastReadAt: number) => (await invoke('local-db:bots:list', { lastReadAtByBotId: { 'bot-a': lastReadAt } }) as Array<{ id: string; unreadCount: number; lastMessagePreview: string }>).find(bot => bot.id === 'bot-a')!;
      expect(await list(row.createdAt - 1)).toMatchObject({ unreadCount: 1, lastMessagePreview: 'Explicit private reply' });
      expect(await getBotRemoteResourceSource('bot-a')).toMatchObject({ lastReplyAt: row.createdAt, lastMessagePreview: 'Explicit private reply' });
      expect(await list(row.createdAt)).toMatchObject({ unreadCount: 0 });
      h.sqlite!.prepare('UPDATE messages SET rewind_at=? WHERE id=?').run(row.createdAt + 3, sent.messageId);
      expect(await list(row.createdAt - 1)).toMatchObject({ unreadCount: 0 });
      expect((await getBotRemoteResourceSource('bot-a')).lastReplyAt).toBe(0);
      h.sqlite!.prepare('UPDATE messages SET rewind_at=NULL WHERE id=?').run(sent.messageId);
      h.sqlite!.prepare('UPDATE sessions SET cleared_at=? WHERE id=?').run(row.createdAt + 3, sent.targetSessionId);
      expect(await list(row.createdAt - 1)).toMatchObject({ unreadCount: 0 });
      expect((await getBotRemoteResourceSource('bot-a')).lastReplyAt).toBe(0);
    } finally { release(); }
  });

  it.each(['Private reply', '"Private reply"', '123', '{"reply":"ok"}', 'line one\nline two'])('compares exact persisted private text on retries: %s', async message => {
    await seedPair(); seedGroupLane();
    const release = registerGroupToolAuthority('group-lane', { botId: 'bot-a', mode: 'owner',
      sourceGroup: { groupId: 'fixture' }, isCurrent: () => true, validate: async () => {} });
    const service = createBotDirectMessageService({});
    const input = { callerSessionId: 'group-lane', message, idempotencyKey: 'exact-text-fixture' };
    try {
      const first = await service.sendToUser(input);
      expect(first).toMatchObject({ ok: true, delivered: true });
      if (!first.ok) throw new Error(first.message);
      const storedContent = h.sqlite!.prepare('SELECT content FROM messages WHERE id=?').pluck().get(first.messageId) as string;
      expect(storedContent).toBe(serializeMessageContent('assistant', message));
      expect(projectStoredMessageContent('assistant', storedContent)).toBe(message);
      expect(await service.sendToUser(input)).toEqual(first);
      expect(await service.sendToUser({ ...input, message: message + ' changed' }))
        .toMatchObject({ ok: false, errorCode: 'IDEMPOTENCY_CONFLICT' });
      if (message === '123') {
        expect(await service.sendToUser({ ...input, message: '"123"' }))
          .toMatchObject({ ok: false, errorCode: 'IDEMPOTENCY_CONFLICT' });
      }
      if (message === '"Private reply"') {
        expect(await service.sendToUser({ ...input, message: 'Private reply' }))
          .toMatchObject({ ok: false, errorCode: 'IDEMPOTENCY_CONFLICT' });
      }
      expect(h.sqlite!.prepare("SELECT count(*) FROM messages WHERE client_id LIKE 'bot-group-private:%'").pluck().get()).toBe(1);
    } finally { release(); }
  });

  it.each([
    { message: '"hello"', conflicting: 'hello' },
    { message: '"123"', conflicting: '123' },
    { message: '[{"type":"text","text":"hi"}]', conflicting: 'hi' },
    { message: '123', conflicting: '"123"' },
  ])('preserves raw equality when retrying legacy persisted private text: $message', async ({ message, conflicting }) => {
    await seedPair(); seedGroupLane();
    const release = registerGroupToolAuthority('group-lane', { botId: 'bot-a', mode: 'owner',
      sourceGroup: { groupId: 'fixture' }, isCurrent: () => true, validate: async () => {} });
    const idempotencyKey = 'legacy-exact-text-fixture';
    const clientId = `bot-group-private:group-lane:${idempotencyKey}`;
    h.sqlite!.prepare(
      'INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('legacy-msg-1', clientId, 'session-1', 'assistant', message, 100);
    const service = createBotDirectMessageService({});
    try {
      expect(await service.sendToUser({ callerSessionId: 'group-lane', message, idempotencyKey })).toEqual({
        ok: true,
        messageId: 'legacy-msg-1',
        targetSessionId: 'session-1',
        delivered: true,
      });
      expect(await service.sendToUser({ callerSessionId: 'group-lane', message: conflicting, idempotencyKey }))
        .toMatchObject({ ok: false, errorCode: 'IDEMPOTENCY_CONFLICT' });
    } finally { release(); }
  });

  it.each(['revoked', 'owner-changed'] as const)('removes an unpublished group private message when %s during persistence', async failure => {
    await seedPair(); seedGroupLane();
    let revoked = false;
    const release = registerGroupToolAuthority('group-lane', { botId: 'bot-a', mode: 'owner',
      sourceGroup: { groupId: 'fixture' }, isCurrent: () => true,
      validate: async () => { if (revoked) throw new GroupToolAuthorizationError(); } });
    const originalTx = h.tx!;
    h.tx = async (name, args) => {
      const result = await originalTx(name, args);
      if (name === 'message.insert' && (args as { publication?: string }).publication === 'stage') {
        expect(h.sqlite!.prepare("SELECT count(*) FROM messages WHERE content = 'Must stay private' AND rewind_at IS NULL").pluck().get()).toBe(0);
        if (failure === 'revoked') revoked = true;
        else h.ownerScopeKey = 'owner-b:2';
      }
      return result;
    };
    const service = createBotDirectMessageService({
      captureOwnerScope: () => ({ ownerScopeKey: h.ownerScopeKey, ownerStamp: { dataOwnerId: 'owner-a', ownerGeneration: 1 } }),
      isOwnerScopeCurrent: scope => scope.ownerScopeKey === h.ownerScopeKey });
    try {
      expect(await service.sendToUser({ callerSessionId: 'group-lane', message: 'Must stay private', idempotencyKey: 'post-write-revoke' }))
        .toMatchObject({ ok: false, errorCode: 'GROUP_AUTHORIZATION_REQUIRED' });
      expect(h.sqlite!.prepare("SELECT count(*) FROM messages WHERE content = 'Must stay private'").pluck().get()).toBe(0);
    } finally { h.tx = originalTx; release(); }
  });

});

afterAll(() => {
  resetCustomMcpRegistry();
  h.sqlite?.close();
  rmSync(h.userDataDir, { recursive: true, force: true });
});


describe('Bot self control uses the same profile authority as settings', () => {
  it('applies only supported fields from the bound project and rejects stale files', async () => {
    const canonical = await invoke('local-db:bots:create-canonical-session', { botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 1 });
    const sessionId = canonical.session.id;
    const profile = await invoke('local-db:bots:get', 'bot-1');
    const provisionAutomations = vi.spyOn(botProjectMode, 'ensureBotProjectAutomations').mockResolvedValue(false);
    try {
      await invoke('local-db:bots:update', { id: 'bot-1', capabilities: { projectMode: true } });
    } finally {
      provisionAutomations.mockRestore();
    }
    const service = createBotCapabilityService(capabilityDeps);
    const current = await service.inspect({ callerSessionId: sessionId });
    if (!current.ok) throw new Error(current.message);
    const expectedVersion = current.state.profile.version;
    const folder = join(profile.homeDir, 'workspace', '.cindy', 'settings');
    mkdirSync(folder, { recursive: true });
    const file = join(folder, 'profile.json');
    const request = { callerSessionId: sessionId, expectedVersion, fromProject: true as const };
    writeFileSync(file, JSON.stringify({ expectedVersion, permissions: 'trusted' }));
    expect(await service.updateProfile(request)).toMatchObject({ ok: false });
    writeFileSync(file, JSON.stringify({ expectedVersion, description: 'Family assistant', userContextSource: '' }));
    expect(await service.updateProfile(request)).toMatchObject({ ok: true });
    expect(await service.inspect({ callerSessionId: sessionId })).toMatchObject({ state: { profile: { description: 'Family assistant' } } });
    expect(await service.updateProfile(request)).toMatchObject({ ok: false });
  });

  it('patches requested fields while regenerating only the default identity', async () => {
    const canonical = await invoke('local-db:bots:create-canonical-session', { botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 1 });
    const sessionId = canonical.session.id;
    const service = createBotCapabilityService(capabilityDeps);
    const initial = await service.inspect({ callerSessionId: sessionId });
    expect(initial.ok).toBe(true);
    if (!initial.ok) throw new Error('Expected current Bot');
    const before = await invoke('local-db:bots:get', 'bot-1');
    expect(await service.updateProfile({ callerSessionId: sessionId,
      expectedVersion: initial.state.profile.version, name: 'Renamed' })).toMatchObject({ ok: true, effective: 'next-turn' });
    const after = await invoke('local-db:bots:get', 'bot-1');
    expect(after.name).toBe('Renamed');
    expect(after.capabilities).toEqual(before.capabilities);
    expect(after.identitySource).toBe(buildDefaultBotIdentity('Renamed', before.description));
    expect(after.canonicalSessionId).toBe(before.canonicalSessionId);
    expect(await service.updateProfile({ callerSessionId: sessionId,
      expectedVersion: initial.state.profile.version, name: 'Stale' })).toMatchObject({ ok: false });
    expect(await service.inspect({ callerSessionId: 'not-a-bot' })).toMatchObject({ ok: false });
    expect((await invoke('local-db:bots:get', 'bot-1')).name).toBe('Renamed');
  });
});


describe('Teammate model selection shares profile persistence and route reconciliation', () => {
  it('accepts the saved permanent choice over a legacy baseline after restart', async () => {
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 1,
    });
    const sessionId = created.session.id as string;
    const before = await invoke('local-db:bots:get', 'bot-1');
    const legacy = JSON.stringify({ scopeId: 'legacy', agentKind: 'codex', model: 'old-model',
      providerId: 'removed-provider', effort: 'medium', fastMode: false });
    h.sqlite!.prepare('UPDATE sessions SET scheduled_model_baseline = ? WHERE id = ?').run(legacy, sessionId);
    const readBaseline = () => h.sqlite!.prepare('SELECT scheduled_model_baseline FROM sessions WHERE id = ?')
      .pluck().get(sessionId) as string | null;
    await invoke('local-db:bots:update', { id: 'bot-1', acceptSavedModelSelectionVersion: before.currentVersion });
    const after = await invoke('local-db:bots:get', 'bot-1');
    expect(after.capabilities).toEqual(before.capabilities);
    expect(after.currentVersion).toBe(before.currentVersion + 1);
    expect(JSON.parse(readBaseline()!)).toMatchObject({ pendingBotProfileVersion: after.currentVersion });
    const chain = await modelSettings.readEffectiveBotModelChain(after.capabilities);
    const restoreOld = vi.fn(async () => { throw new Error('removed provider must not be restored'); });
    const cold = createBotModelRouteReconciler({ ownerEpoch: () => h.ownerScopeKey,
      read: async () => ({ chain, current: { agentKind: 'codex', model: 'old-model', providerId: 'removed-provider',
        effort: 'medium', fastMode: false }, hasRuntimeOverride: false, scheduledModelBaseline: readBaseline() }),
      apply: async () => { throw new Error('route not ready'); },
      onSelectionAccepted: async (id, expected) => h.sqlite!.prepare(
        'UPDATE sessions SET scheduled_model_baseline = NULL WHERE id = ? AND scheduled_model_baseline IS ?',
      ).run(id, expected ?? null).changes === 1,
    });
    const scope = createScheduledModelScope({ read: async () => ({ profile: {
      agentKind: 'codex', model: 'old-model', providerId: 'removed-provider', effort: 'medium', fastMode: false,
    }, baseline: readBaseline() }), write: async () => {}, apply: restoreOld, isBusy: () => false, createId: () => 'unused' });
    await scope.restore(sessionId);
    expect(restoreOld).not.toHaveBeenCalled();
    await expect(cold(sessionId)).rejects.toThrow('route not ready');
    expect(JSON.parse(readBaseline()!)).toMatchObject({ pendingBotProfileVersion: after.currentVersion });
    const applied: unknown[] = [];
    const ready = createBotModelRouteReconciler({ ownerEpoch: () => h.ownerScopeKey,
      read: async () => ({ chain, current: { agentKind: 'codex', model: 'old-model', providerId: 'removed-provider',
        effort: 'medium', fastMode: false }, hasRuntimeOverride: false, scheduledModelBaseline: readBaseline() }),
      apply: async (_id, route) => { applied.push(route); },
      onSelectionAccepted: async (id, expected) => h.sqlite!.prepare(
        'UPDATE sessions SET scheduled_model_baseline = NULL WHERE id = ? AND scheduled_model_baseline IS ?',
      ).run(id, expected ?? null).changes === 1,
    });
    await ready(sessionId);
    expect(applied).toEqual([expect.objectContaining({ model: chain[0]!.model, providerId: chain[0]!.providerId })]);
    expect(readBaseline()).toBeNull();
    await expect(invoke('local-db:bots:update', { id: 'bot-1', acceptSavedModelSelectionVersion: before.currentVersion }))
      .rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  });

  it.each(['save-first', 'automation-first'] as const)('does not resurrect an old route when %s races baseline capture', async (order) => {
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 1,
    });
    const sessionId = created.session.id as string;
    const read = async () => {
      const row = h.sqlite!.prepare(`SELECT s.agent_kind AS agentKind, s.model, s.provider_id AS providerId, s.effort, s.fast_mode AS fastMode,
        s.scheduled_model_baseline AS baseline, json_array(p.id, p.current_version) AS profileRevision
        FROM sessions s JOIN bot_session_links l ON l.session_id = s.id
        JOIN bot_profiles p ON p.id = l.bot_id WHERE s.id = ?`)
        .get(sessionId) as ScheduledModelSelection & { baseline: string | null; profileRevision: string };
      return { profile: { ...row, fastMode: !!row.fastMode }, baseline: row.baseline, profileRevision: row.profileRevision };
    };
    const apply = async (_id: string, route: Omit<ScheduledModelSelection, 'effort'> & { effort: string | null }) => {
      h.sqlite!.prepare('UPDATE sessions SET agent_kind = ?, model = ?, provider_id = ?, effort = ?, fast_mode = ? WHERE id = ?')
        .run(route.agentKind, route.model, route.providerId, route.effort ?? '', Number(route.fastMode), sessionId);
    };
    const reconcile = createBotModelRouteReconciler({ ownerEpoch: () => h.ownerScopeKey,
      withSessionLock: withSendToSessionLock,
      read: async () => {
        const state = await read();
        const bot = await invoke('local-db:bots:get', 'bot-1');
        return { chain: await modelSettings.readEffectiveBotModelChain(bot.capabilities),
          current: state.profile, hasRuntimeOverride: true,
          scheduledModelBaseline: state.baseline };
      }, apply,
      onSelectionAccepted: async (id, expected) => h.sqlite!.prepare(
        'UPDATE sessions SET scheduled_model_baseline = NULL WHERE id = ? AND scheduled_model_baseline IS ?',
      ).run(id, expected ?? null).changes === 1,
    });
    let savingReachedLock!: () => void;
    const waiting = new Promise<void>((resolve) => { savingReachedLock = resolve; });
    configureBotModelSelectionCoordinator(createBotModelSelectionCoordinator({
      acquireSessionLock: (id) => { savingReachedLock(); return acquireSendToSessionLock(id); },
      cancelRecovery: () => {},
      invalidate: reconcile.invalidate,
    }));
    const deps = { read, apply, isBusy: () => false, createId: () => 'race-scope',
      prepareBaseline: (id: string) => reconcile(id, true),
      write: async (_id: string, baseline: Parameters<typeof writeScheduledModelBaselineIfProfileCurrent>[2] | null, revision?: string | null) => {
        if (baseline) return writeScheduledModelBaselineIfProfileCurrent({
          exec: async (sql, params) => h.sqlite!.prepare(sql).run(...params),
        }, sessionId, baseline, revision ?? null);
        h.sqlite!.prepare('UPDATE sessions SET scheduled_model_baseline = ? WHERE id = ?')
          .run(baseline ? JSON.stringify(baseline) : null, sessionId);
      },
    };
    const scope = createScheduledModelScope(deps);
    const save = () => invoke('local-db:bots:update', { id: 'bot-1', capabilities: {
      permissions: 'auto',
      modelChainOverride: [{ harness: 'codex', model: 'new-saved-model', providerId: null, effort: 'medium', fastMode: false }],
    } });
    if (order === 'automation-first') {
      const release = await acquireSendToSessionLock(sessionId);
      const saving = save();
      try {
        await waiting;
        await scope.begin(sessionId);
        expect(JSON.parse((await read()).baseline!).model).not.toBe('new-saved-model');
      } finally { release(); }
      await saving;
      expect(JSON.parse((await read()).baseline!)).toMatchObject({ pendingBotProfileVersion: 2 });
    } else {
      await save();
    }
    expect(h.sqlite!.prepare('SELECT permission_mode FROM sessions WHERE id = ?').pluck().get(sessionId)).toBe('auto');
    await withSendToSessionLock(sessionId, () => scope.begin(sessionId));
    expect(JSON.parse((await read()).baseline!)).toMatchObject({ agentKind: 'codex', model: 'new-saved-model' });
    await apply(sessionId, { agentKind: 'pi', model: 'temporary', providerId: null, effort: null, fastMode: false });
    await withSendToSessionLock(sessionId, () => createScheduledModelScope(deps).restore(sessionId));
    expect((await read()).profile).toMatchObject({ agentKind: 'codex', model: 'new-saved-model' });
    expect((await read()).baseline).toBeNull();
  });

  it('fences a new lane baseline writer outside the model-save lock snapshot', async () => {
    let sessionId = '';
    const read = async () => {
      const row = h.sqlite!.prepare(`SELECT s.agent_kind AS agentKind, s.model, s.provider_id AS providerId,
        s.effort, s.fast_mode AS fastMode, s.scheduled_model_baseline AS baseline,
        json_array(p.id, p.current_version) AS profileRevision
        FROM sessions s JOIN bot_session_links l ON l.session_id = s.id
        JOIN bot_profiles p ON p.id = l.bot_id WHERE s.id = ?`).get(sessionId) as
        ScheduledModelSelection & { baseline: string | null; profileRevision: string };
      return { profile: { ...row, fastMode: !!row.fastMode }, baseline: row.baseline, profileRevision: row.profileRevision };
    };
    const db = { exec: async (sql: string, params: unknown[]) => h.sqlite!.prepare(sql).run(...params) };
    configureBotModelSelectionCoordinator(async (ids, operation) => {
      const lane = await ensureBotChannelLaneSession({ botId: 'bot-1', routeKey: 'im:feishu:fixture:g:save-race', title: 'New lane' });
      if (!lane.ok) throw new Error(lane.message);
      sessionId = lane.sessionId;
      expect(ids).not.toContain(sessionId);
      let reachedWrite!: () => void;
      const writing = new Promise<void>((resolve) => { reachedWrite = resolve; });
      let releaseWrite!: () => void;
      const committed = new Promise<void>((resolve) => { releaseWrite = resolve; });
      const scope = createScheduledModelScope({ read, createId: () => 'late-lane', isBusy: () => false,
        apply: async () => undefined,
        write: async (id, baseline, revision) => {
          if (!baseline) return;
          reachedWrite();
          await committed;
          return writeScheduledModelBaselineIfProfileCurrent(db, id, baseline, revision ?? null);
        },
      });
      const capture = scope.begin(sessionId);
      await writing;
      const result = await operation().finally(releaseWrite);
      await expect(capture).rejects.toThrow(ScheduledModelSelectionBusyError);
      return result;
    });
    await invoke('local-db:bots:update', { id: 'bot-1', capabilities: {
      modelChainOverride: [{ harness: 'codex', model: 'new-saved-model', providerId: null, effort: 'medium', fastMode: false }],
    } });
    expect(JSON.parse((await read()).baseline!)).toMatchObject({ pendingBotProfileVersion: 2 });
    const bot = await invoke('local-db:bots:get', 'bot-1');
    const apply = async (_id: string, route: ScheduledModelSelection) => {
      h.sqlite!.prepare('UPDATE sessions SET agent_kind = ?, model = ?, provider_id = ?, effort = ?, fast_mode = ? WHERE id = ?')
        .run(route.agentKind, route.model, route.providerId, route.effort ?? '', Number(route.fastMode), sessionId);
    };
    const cold = createBotModelRouteReconciler({ ownerEpoch: () => h.ownerScopeKey,
      read: async () => ({ chain: await modelSettings.readEffectiveBotModelChain(bot.capabilities),
        current: (await read()).profile, hasRuntimeOverride: false, scheduledModelBaseline: (await read()).baseline }), apply,
      onSelectionAccepted: async (id, expected) => h.sqlite!.prepare(
        'UPDATE sessions SET scheduled_model_baseline = NULL WHERE id = ? AND scheduled_model_baseline IS ?',
      ).run(id, expected ?? null).changes === 1,
    });
    expect(await cold.preview(sessionId)).toMatchObject({ model: 'new-saved-model' });
    const deps = { read, apply, isBusy: () => false, createId: () => 'retry', prepareBaseline: cold,
      write: async (id: string, baseline: Parameters<typeof writeScheduledModelBaselineIfProfileCurrent>[2] | null, revision?: string | null) => {
        if (baseline) return writeScheduledModelBaselineIfProfileCurrent(db, id, baseline, revision ?? null);
        h.sqlite!.prepare('UPDATE sessions SET scheduled_model_baseline = NULL WHERE id = ?').run(id);
      },
    };
    await createScheduledModelScope(deps).begin(sessionId);
    expect(JSON.parse((await read()).baseline!)).toMatchObject({ model: 'new-saved-model' });
    await apply(sessionId, { agentKind: 'pi', model: 'temporary', providerId: null, effort: null, fastMode: false });
    await createScheduledModelScope(deps).restore(sessionId);
    expect((await read()).profile).toMatchObject({ model: 'new-saved-model' });
  });

  it('commits a new model and retires its restore before runtime refresh, while unrelated edits retain it', async () => {
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 1,
    });
    const sessionId = created.session.id;
    const baseline = JSON.stringify({ scopeId: 'automation', agentKind: 'pi', model: 'old-model', providerId: null, effort: null, fastMode: false });
    h.sqlite!.prepare('UPDATE sessions SET scheduled_model_baseline = ? WHERE id = ?').run(baseline, sessionId);
    const readBaseline = () => (h.sqlite!.prepare('SELECT scheduled_model_baseline AS baseline FROM sessions WHERE id = ?').get(sessionId) as { baseline: string | null }).baseline;
    await invoke('local-db:bots:update', { id: 'bot-1', name: 'Renamed companion' });
    expect(readBaseline()).toBe(baseline);
    h.requestRuntimeRefresh.mockClear();
    const runTx = h.tx!;
    h.tx = async (name, args) => {
      const result = await runTx(name, args);
      if (name === 'bots.updateProfile') throw new Error('simulated process loss after commit');
      return result;
    };
    await expect(invoke('local-db:bots:update', { id: 'bot-1', capabilities: {
      modelChainOverride: [{ harness: 'codex', model: 'new-saved-model', providerId: null, effort: 'medium', fastMode: false }],
    } })).rejects.toThrow('simulated process loss after commit');
    expect(h.requestRuntimeRefresh).not.toHaveBeenCalled();
    expect(JSON.parse(readBaseline()!)).toMatchObject({ pendingBotProfileVersion: 3 });
    const profile = await invoke('local-db:bots:get', 'bot-1');
    const chain = await modelSettings.readEffectiveBotModelChain(profile.capabilities);
    const apply = vi.fn();
    const cold = createBotModelRouteReconciler({ ownerEpoch: () => h.ownerScopeKey,
      read: async () => ({ chain, current: { agentKind: 'pi', model: 'temporary-model', providerId: null, effort: null, fastMode: false },
        scheduledModelBaseline: readBaseline(), hasRuntimeOverride: false }), apply,
      onSelectionAccepted: async (id, expected) => h.sqlite!.prepare(
        'UPDATE sessions SET scheduled_model_baseline = NULL WHERE id = ? AND scheduled_model_baseline IS ?',
      ).run(id, expected ?? null).changes === 1,
    });
    expect(await cold.preview(sessionId)).toMatchObject({ agentKind: 'codex', model: 'new-saved-model' });
    await cold(sessionId);
    expect(apply).toHaveBeenCalledWith(sessionId, expect.objectContaining({ agentKind: 'codex', model: 'new-saved-model' }), expect.anything());
    expect(readBaseline()).toBeNull();
  });

  async function setupModelControl() {
    const canonical = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 1,
    });
    const model = { ...h.providers[0]!.models.pi![0]!, id: 'enabled-alternate-model' };
    h.providers[0]!.models.pi!.push(model);
    model.efforts = ['low', 'high'];
    model.defaultEnabled = true;
    return { sessionId: canonical.session.id as string,
      service: createBotCapabilityService(capabilityDeps),
      id: JSON.stringify(['pi', 'xd', model.id]), model };
  }

  it('requires a custom route to own the teammate effort', async () => {
    const { service, sessionId, model } = await setupModelControl();
    const { configureTaskModelGroupPreview } = await import('../../../maker-ipc/appDefaultModelControl.js');
    const { readModelGroupsConfig, writeModelGroupsConfig } = await import('../../../model-groups/store.js');
    const previous = readModelGroupsConfig();
    const id = 'model-group:fixture-expert';
    const picked = { harness: 'pi' as const, providerId: 'xd', model: model.id, effort: 'low', fastMode: false };
    try {
      writeModelGroupsConfig({ ...previous, routes: [...previous.routes, { id: 'fixture-expert', name: 'Fixture expert',
        strategy: 'order', effort: 'low', candidates: [{ agentKind: 'pi', providerId: 'xd', model: model.id }] }] });
      configureTaskModelGroupPreview(async groupId => groupId === 'fixture-expert' ? picked : null);
      const before = await invoke('local-db:bots:get', 'bot-1');
      const patch = { callerSessionId: sessionId, expectedVersion: before.currentVersion };
      for (const effort of ['high', '']) {
        expect(await service.updateProfile({ ...patch, modelChain: [{ id, effort }] }))
          .toMatchObject({ ok: false, errorCode: 'BOT_PROFILE_UPDATE_FAILED' });
      }
      expect(await invoke('local-db:bots:get', 'bot-1')).toEqual(before);
      expect(await service.updateProfile({ ...patch, modelChain: [{ id }] })).toMatchObject({ ok: true });
      const after = await invoke('local-db:bots:get', 'bot-1');
      expect(after.capabilities.modelChainOverride).toEqual([{ ...picked, modelGroup: 'fixture-expert' }]);
      const listed = await service.models({ callerSessionId: sessionId });
      expect(listed).toMatchObject({ ok: true, available: expect.arrayContaining([expect.objectContaining({ id, efforts: [] })]) });
    } finally {
      configureTaskModelGroupPreview(null);
      writeModelGroupsConfig(previous);
    }
  });

  it('saves a plugin model for an existing companion Lead', async () => {
    const created = await invoke('local-db:bots:create-canonical-session', {
      botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 1,
    });
    const sessionId = created.session.id;
    h.sqlite!.prepare("UPDATE sessions SET orca_role = 'lead' WHERE id = ?").run(sessionId);
    const plugin: BotModelRoute = {
      harness: 'acp', providerId: 'acp-plugin:fixture:echo', model: 'default', effort: '', fastMode: false,
    };

    await invoke('local-db:bots:update', { id: 'bot-1', capabilities: { modelChainOverride: [plugin] } });

    expect(await invoke('local-db:bots:get', 'bot-1')).toMatchObject({
      canonicalSessionId: sessionId,
      capabilities: { modelChain: [plugin], modelChainOverride: [plugin] },
    });
    expect(h.requestRuntimeRefresh).toHaveBeenCalledWith(sessionId, 'model');
  });

  it('reaccepts the same model through the teammate tool without treating a rename as recovery', async () => {
    const { service, sessionId, id } = await setupModelControl();
    const modelChain = [{ id, effort: 'low', fastMode: false }];
    expect(await service.updateProfile({ callerSessionId: sessionId, expectedVersion: 1, modelChain }))
      .toMatchObject({ ok: true });
    const before = await invoke('local-db:bots:get', 'bot-1');
    const legacy = JSON.stringify({ scopeId: 'legacy', agentKind: 'codex', model: 'old-model',
      providerId: 'removed-provider', effort: 'medium', fastMode: false });
    h.sqlite!.prepare('UPDATE sessions SET scheduled_model_baseline = ? WHERE id = ?').run(legacy, sessionId);
    const readBaseline = () => h.sqlite!.prepare('SELECT scheduled_model_baseline FROM sessions WHERE id = ?')
      .pluck().get(sessionId) as string;
    expect(await service.updateProfile({ callerSessionId: sessionId, expectedVersion: before.currentVersion, name: 'New name' }))
      .toMatchObject({ ok: true });
    expect(readBaseline()).toBe(legacy);
    const renamed = await invoke('local-db:bots:get', 'bot-1');
    expect(await service.updateProfile({ callerSessionId: sessionId, expectedVersion: renamed.currentVersion, modelChain }))
      .toMatchObject({ ok: true });
    const after = await invoke('local-db:bots:get', 'bot-1');
    expect(after.capabilities).toEqual(before.capabilities);
    expect(after.name).toBe('New name');
    expect(JSON.parse(readBaseline())).toMatchObject({ pendingBotProfileVersion: after.currentVersion });
    expect(after.currentVersion).toBe(renamed.currentVersion + 1);
  });

  it('saves a plugin engine of this computer into its own chain through the teammate tool', async () => {
    const { service, sessionId, id } = await setupModelControl();
    pluginEngineViews.list = () => [{ key: 'agy:agy', providerId: 'acp-plugin:agy:agy', ghostId: 'agy', harnessId: 'agy', name: 'Antigravity',
      availability: { state: 'available' }, models: ['gemini-3-pro', 'gemini-3-pro '].map(id => ({
        id, displayName: 'Gemini 3 Pro', efforts: ['high'],
      })),
      permissionModes: [], defaultPermissionMode: 'ask' }];
    try {
      const appDefault = getSelectedNewMakerRoute(h.ownerScopeKey);
      const listed = await service.models({ callerSessionId: sessionId });
      if (!listed.ok) throw new Error(listed.message);
      const choice = listed.available.find(item => item.route.harness === 'acp' && item.route.model === 'gemini-3-pro');
      expect(choice).toMatchObject({ route: { harness: 'acp', providerId: 'acp-plugin:agy:agy', model: 'gemini-3-pro' } });
      const alias = listed.available.find(item => item.route.model === 'gemini-3-pro ');
      const before = await invoke('local-db:bots:get', 'bot-1');
      const baseline = JSON.stringify({ scopeId: 'legacy', agentKind: 'pi', model: 'old-model' });
      h.sqlite!.prepare('UPDATE sessions SET scheduled_model_baseline = ? WHERE id = ?').run(baseline, sessionId);
      expect(await service.updateProfile({ callerSessionId: sessionId, expectedVersion: 1,
        modelChain: [{ id: choice!.id }, { id: alias!.id }] })).toMatchObject({ ok: false, errorCode: 'BOT_PROFILE_UPDATE_FAILED' });
      expect(await invoke('local-db:bots:get', 'bot-1')).toEqual(before);
      expect(h.sqlite!.prepare('SELECT scheduled_model_baseline FROM sessions WHERE id = ?').pluck().get(sessionId)).toBe(baseline);
      expect(await service.updateProfile({ callerSessionId: sessionId, expectedVersion: 1,
        modelChain: [{ id: choice!.id, effort: 'high', fastMode: false }, { id, effort: 'low' }] })).toMatchObject({ ok: true, effective: 'next-turn' });
      const after = await invoke('local-db:bots:get', 'bot-1');
      expect(await modelSettings.readEffectiveBotModelChain(after.capabilities)).toEqual([
        { harness: 'acp', providerId: 'acp-plugin:agy:agy', model: 'gemini-3-pro', effort: 'high', fastMode: false },
      ]);
      expect(getSelectedNewMakerRoute(h.ownerScopeKey)).toEqual(appDefault);
      expect(await service.updateProfile({ callerSessionId: sessionId, expectedVersion: after.currentVersion,
        modelChain: [{ id: choice!.id, fastMode: true }] })).toMatchObject({ ok: false });
    } finally { pluginEngineViews.list = null; }
  });

  it('saves its own model chain, applies it through the send resolver, and resets independently of new tasks', async () => {
    const { service, sessionId, id } = await setupModelControl();
    await invoke('local-db:bots:create', { id: 'bot-2', name: 'Other teammate', avatar: '🐈' });
    const before = await invoke('local-db:bots:get', 'bot-1');
    const other = await invoke('local-db:bots:get', 'bot-2');
    const appDefault = getSelectedNewMakerRoute(h.ownerScopeKey);
    const botDefault = await modelSettings.readEffectiveBotModelChain({ modelChainOverride: null });
    expect(await service.updateProfile({ callerSessionId: sessionId, expectedVersion: 1,
      modelChain: [{ id, effort: 'low', fastMode: false }] })).toMatchObject({ ok: true, effective: 'next-turn' });
    const after = await invoke('local-db:bots:get', 'bot-1');
    const chain = await modelSettings.readEffectiveBotModelChain(after.capabilities);
    expect(chain).toEqual([{ harness: 'pi', providerId: 'xd', model: 'enabled-alternate-model', effort: 'low', fastMode: false }]);
    expect(after.identitySource).toBe(before.identitySource);
    expect(after.canonicalSessionId).toBe(sessionId);
    for (const key of ['skills', 'mcpServers', 'toolsets', 'memory', 'permissions'])
      expect(after.capabilities[key]).toEqual(before.capabilities[key]);
    expect(await invoke('local-db:bots:get', 'bot-2')).toEqual(other);
    expect(getSelectedNewMakerRoute(h.ownerScopeKey)).toEqual(appDefault);
    const apply = vi.fn();
    await createBotModelRouteReconciler({ ownerEpoch: () => h.ownerScopeKey,
      read: async () => ({ chain, current: { agentKind: 'pi', model: 'grok-4.5', providerId: null, effort: 'high', fastMode: false }, hasRuntimeOverride: false }), apply,
    })(sessionId);
    expect(apply).toHaveBeenCalledWith(sessionId, expect.objectContaining({ effort: 'low', model: 'enabled-alternate-model' }), expect.anything());
    expect(await service.updateProfile({ callerSessionId: sessionId, expectedVersion: 1, modelChain: null })).toMatchObject({ ok: false });
    expect(await service.updateProfile({ callerSessionId: sessionId, expectedVersion: 2, modelChain: null })).toMatchObject({ ok: true });
    const restored = await invoke('local-db:bots:get', 'bot-1');
    expect(restored.capabilities.modelChainOverride).toBeNull();
    expect(await modelSettings.readEffectiveBotModelChain(restored.capabilities)).toEqual(botDefault);
    const nextDefault = { ...appDefault!, effort: 'low' };
    setNewMakerDraftCache({ selectedRoute: nextDefault, lastByVendor: {}, effortByModel: {}, fastModeByModel: {} }, h.ownerScopeKey);
    expect(await modelSettings.readEffectiveBotModelChain(restored.capabilities)).toEqual(botDefault);
  });

  it.each(['disabled', 'disconnected', 'effort', 'fast', 'duplicate', 'unknown', 'owner', 'foreign'] as const)(
    'rejects %s selection without changing profile or app defaults', async (kind) => {
      const { service, sessionId, id, model } = await setupModelControl();
      const before = await invoke('local-db:bots:get', 'bot-1');
      const appDefault = getSelectedNewMakerRoute(h.ownerScopeKey);
      const choice = { id, effort: 'low', fastMode: false };
      if (kind === 'disabled') model.defaultEnabled = false;
      if (kind === 'disconnected') h.providers[0]!.connected = false;
      if (kind === 'effort') choice.effort = 'ultra';
      if (kind === 'fast') choice.fastMode = true;
      if (kind === 'unknown') choice.id = 'not-a-route';
      if (kind === 'owner') h.ownerBoundaryPending = true;
      const result = await service.updateProfile({ callerSessionId: kind === 'foreign' ? 'ordinary-session' : sessionId,
        expectedVersion: 1, modelChain: kind === 'duplicate' ? [choice, choice] : [choice] });
      expect(result).toMatchObject({ ok: false });
      h.ownerBoundaryPending = false;
      expect(await invoke('local-db:bots:get', 'bot-1')).toEqual(before);
      expect(getSelectedNewMakerRoute(h.ownerScopeKey)).toEqual(appDefault);
    });
});


function observeBotReadConcurrency(onRead?: (sql: string, rows: unknown[][]) => void) {
  let active = 0;
  let peak = 0;
  const transport: DbTransport = {
    async send<R>(op: string, args: unknown): Promise<R> {
      if (op !== 'rawAll') throw new Error(`unexpected read operation: ${op}`);
      const { sql, params } = args as { sql: string; params: unknown[] };
      peak = Math.max(peak, ++active);
      try {
        const rows = h.sqlite!.prepare(sql).raw().all(...params) as unknown[][];
        onRead?.(sql, rows);
        await new Promise<void>((resolve) => setImmediate(resolve));
        return rows as R;
      } finally { active--; }
    },
    on() {}, onTerminated() {}, async close() {},
  };
  h.db = createDrizzleProxy(transport);
  return () => peak;
}

it.each(['local', 'remote', 'resources'])('bounds %s companion roster reads without dropping profiles', async (entry) => {
  const [profile] = await h.db!.select().from(botProfiles);
  const [version] = await h.db!.select().from(botProfileVersions);
  for (let i = 2; i <= 20; i++) {
    const id = `roster-${i}`;
    await h.db!.insert(botProfiles).values({ ...profile, id, displayName: id });
    await h.db!.insert(botProfileVersions).values({ ...version, id: `${id}-version`, botId: id });
  }
  const peak = observeBotReadConcurrency();
  const rows = entry === 'resources' ? await listBotRemoteResourceSources()
    : entry === 'remote' ? await runDeviceLinkInvokeContext(
      { controllerDeviceId: 'mobile-roster', channel: 'local-db:bots:list' },
      () => invoke('local-db:bots:list', undefined),
    ) : await invoke('local-db:bots:list', undefined);
  expect(rows).toHaveLength(20);
  expect(new Set(rows.map((row: { id: string }) => row.id)).size).toBe(20);
  expect(peak()).toBe(1);
});

it('reads long companion history snapshots sequentially and keeps every latest snapshot', async () => {
  const created = await invoke('local-db:bots:create-canonical-session', {
    botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 1,
  });
  const [session] = await h.db!.select().from(sessions);
  for (let i = 1; i <= 40; i++) {
    const id = `history-${i}`;
    await h.db!.insert(sessions).values({ ...session, id });
    await h.db!.insert(botSessionLinks).values({ id, botId: 'bot-1', sessionId: id, role: 'history', profileVersion: 1, createdAt: i });
    h.sqlite!.prepare(`INSERT INTO bot_runtime_snapshots
      (id, bot_id, session_id, profile_version, agent_kind, working_dir, status, prepared_at, configured_json)
      VALUES (?, 'bot-1', ?, 1, 'pi', '/workspace', 'prepared', ?, '{}')`).run(id, id, i);
  }
  const peak = observeBotReadConcurrency();
  const profile = await invoke('local-db:bots:get', 'bot-1');
  expect(profile.sessions).toHaveLength(41);
  expect(profile.sessions.filter((row: { runtimeSnapshot?: unknown }) => row.runtimeSnapshot)).toHaveLength(40);
  expect(profile.sessions.some((row: { id: string }) => row.id === created.session.id)).toBe(true);
  expect(peak()).toBe(1);
});

it.each([10, 100, 250])('batches latest runtime snapshots for %i linked tasks without returning old JSON', async (count) => {
  await invoke('local-db:bots:create-canonical-session', {
    botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 1,
  });
  const [session] = await h.db!.select().from(sessions);
  const insert = h.sqlite!.prepare(`INSERT INTO bot_runtime_snapshots
    (id, bot_id, session_id, profile_version, agent_kind, working_dir, status, prepared_at, applied_at, configured_json)
    VALUES (?, 'bot-1', ?, 1, 'pi', '/workspace', 'prepared', ?, ?, ?)`);
  for (let i = 0; i < count; i++) {
    const id = `batched-${i}`;
    await h.db!.insert(sessions).values({ ...session, id });
    await h.db!.insert(botSessionLinks).values({ id, botId: 'bot-1', sessionId: id, role: 'history', profileVersion: 1, createdAt: i });
    insert.run(`${id}-old`, id, 100, 999, JSON.stringify({ marker: 'old' }));
    insert.run(`${id}-pending`, id, 200, null, JSON.stringify({ marker: 'pending' }));
    insert.run(`${id}-a`, id, 200, 201, JSON.stringify({ marker: 'tie-a' }));
    insert.run(`${id}-z`, id, 200, 201, JSON.stringify({ marker: 'winner' }));
  }
  let queries = 0;
  let returnedSnapshots = 0;
  const peak = observeBotReadConcurrency((sql, rows) => {
    if (sql.includes('bot_runtime_snapshots')) { queries++; returnedSnapshots += rows.length; }
  });
  const profile = await invoke('local-db:bots:get', 'bot-1');
  expect(queries).toBe(Math.ceil((count + 1) / 100));
  expect(profile.sessions).toHaveLength(count + 1);
  expect(profile.sessions.find((row: { id: string }) => row.id === session.id).runtimeSnapshot).toBeUndefined();
  expect(profile.sessions.filter((row: { runtimeSnapshot?: unknown }) => row.runtimeSnapshot)).toHaveLength(count);
  expect(profile.sessions.filter((row: { id: string }) => row.id !== session.id)
    .every((row: { runtimeSnapshot: { configured: { marker: string } } }) => row.runtimeSnapshot.configured.marker === 'winner')).toBe(true);
  expect(returnedSnapshots).toBe(count);
  expect(peak()).toBe(1);
});

it('rejects an owner switch during batched runtime snapshot reads', async () => {
  await invoke('local-db:bots:create-canonical-session', {
    botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 1,
  });
  const [session] = await h.db!.select().from(sessions);
  for (let i = 0; i < 101; i++) {
    const id = `owner-switch-${i}`;
    await h.db!.insert(sessions).values({ ...session, id });
    await h.db!.insert(botSessionLinks).values({ id, botId: 'bot-1', sessionId: id, role: 'history', profileVersion: 1, createdAt: i });
  }
  let queries = 0;
  observeBotReadConcurrency((sql) => {
    if (sql.includes('bot_runtime_snapshots')) { queries++; h.ownerScopeKey = 'owner-b:2'; }
  });
  await expect(invoke('local-db:bots:get', 'bot-1')).rejects.toThrow('PRECONDITION_FAILED');
  expect(queries).toBe(1);
});

it('rejects a roster read before DbClient publication instead of reporting no buddies', async () => {
  h.dbReady = false;
  try {
    await expect(invoke('local-db:bots:list', undefined)).rejects.toThrow('not ready');
  } finally {
    h.dbReady = true;
  }
  await expect(invoke('local-db:bots:list', undefined)).resolves.toEqual(
    expect.arrayContaining([expect.objectContaining({ id: 'bot-1' })]),
  );
});

describe('Bot capability Skill catalog', () => {
  it('joins shared Skill preparation before listing Skills for creation', async () => {
    const order: string[] = [];
    const service = createBotCapabilityService({
      ...capabilityDeps,
      prepareSharedSkills: async () => { order.push('prepare'); },
      getMaker: () => ({
        listAgentSkills: async () => {
          order.push('list');
          return { skills: [{ name: 'release-check', description: 'Release checklist', enabled: true }] };
        },
      }) as never,
    });

    const result = await service.forCreation({
      botId: 'bot-new', workingDir: '/bots/bot-new/workspace', agentKind: 'pi', assertOwner: () => undefined,
    });

    expect(order).toEqual(['prepare', 'list']);
    expect(result.skill.map((entry) => entry.name)).toContain('release-check');
  });

  it.each(['models', 'setDefaultModel', 'updateProfile'] as const)(
    'blocks %s remote catalog send when the DB instance changes under the same account',
    async (op) => {
      const canonical = await invoke('local-db:bots:create-canonical-session', {
        botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 1,
      });
      const sessionId = canonical.session.id as string;
      const service = createBotCapabilityService(capabilityDeps);
      const control = await import('../../../maker-ipc/appDefaultModelControl.js');
      const remoteChoiceId = JSON.stringify(['claude', 'anthropic', 'claude-sonnet-4-6', 'peer-b']);

      const enteredWait = Promise.withResolvers<void>();
      const releaseWait = Promise.withResolvers<void>();
      const transportSend = vi.fn();
      const simulateRemoteSend = async (preSend?: () => void) => {
        preSend?.();
        enteredWait.resolve();
        await releaseWait.promise;
        preSend?.();
        transportSend();
      };

      const inspectSpy = vi.spyOn(control, 'inspectTeammateModelChoices').mockImplementation(async (options) => {
        await simulateRemoteSend(options?.preSend);
        return { current: null, location: 'peer-b', available: [] };
      });
      const changeSpy = vi.spyOn(control, 'changeAppDefaultModel').mockImplementation(
        async (_id, _effort, _assertCaller, _fastMode, preSend) => {
          await simulateRemoteSend(preSend);
          return {
            current: {
              harness: 'claude',
              providerId: 'anthropic',
              model: 'claude-sonnet-4-6',
              effort: '',
              fastMode: false,
              agentDeviceId: 'peer-b',
            },
          };
        },
      );

      const originalDb = h.db;
      const replacementSqlite = new Database(':memory:');
      try {
        const pending = op === 'models'
          ? service.models({ callerSessionId: sessionId, agentDeviceId: 'peer-b' })
          : op === 'setDefaultModel'
            ? service.setDefaultModel({ callerSessionId: sessionId, id: remoteChoiceId })
            : service.updateProfile({
              callerSessionId: sessionId,
              expectedVersion: 1,
              modelChain: [{ id: remoteChoiceId }],
            });

        await enteredWait.promise;
        h.db = drizzle(replacementSqlite);
        releaseWait.resolve();

        expect(await pending).toMatchObject({ ok: false });
        expect(transportSend).not.toHaveBeenCalled();
      } finally {
        h.db = originalDb;
        replacementSqlite.close();
        inspectSpy.mockRestore();
        changeSpy.mockRestore();
      }
    },
  );
});
