import { holdError, releaseFailure } from './agent/profile-hold.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter, once } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { register as registerTsRequire } from 'tsx/cjs/api';
import WebSocket, { WebSocketServer } from 'ws';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { eq, getTableColumns, getTableName } from 'drizzle-orm';
import {
  DL_TELEGRAM_SET_ONLINE_CHANNEL, DL_TELEGRAM_STATUS_CHANNEL,
  REMOTE_RESOURCE_INVOKE_CHANNEL, REMOTE_RESOURCE_MANIFEST_CHANNEL, REMOTE_RESOURCE_PROTOCOL_VERSION,
  REMOTE_RESOURCE_LIST_CHANNEL, REMOTE_RESOURCE_GET_CHANNEL, RESUMABLE_FILE_TRANSFER_CHANNEL, SSH_ACCESS_CHANNEL, WOL_WAKE_CHANNEL, botGroupViewTopic,
} from '@cindy/device-link';
import { BOT_SETTINGS_ACTION_ID, BOT_SETTINGS_PROTOCOL_VERSION } from '../../desktop/src/shared/botRemoteSettings.ts';
import { CLOUD_IM_SETTINGS_CHANNEL } from '../../desktop/src/shared/cloudImSettings.ts';
import { DeviceLinkClient, DeviceLinkError, PROTOCOL_VERSION, FILE_PEER_CHANNEL, REMOTE_AGENT_CHANNEL, REMOTE_DESKTOP_CHANNEL,
  CONTROLLER_CAPABILITY_ORCA_CATALOG_INVALIDATIONS_V1, DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1, DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1,
  DL_HISTORY_MESSAGES_CHANNEL, DL_SESSION_HANDOFF_CHANNEL, ORCA_REMOTE_WORKER_MODELS_CHANNEL, PROVIDER_GROUP_CHANGED_CHANNEL,
  CONTROLLER_CAPABILITY_EXACT_MESSAGE_NOT_FOUND_V1, SESSION_DELETE_STATUS_CHANNEL,
  ORCA_REMOTE_WORKER_CAPS_CHANNEL, MACHINE_STATUS_CHANNEL, parseMachineStatus,
  PROVIDER_SHARE_RELAY_CAPABILITY, isProviderSharePeer, providerShareGuestPeer, providerShareHostPeer, PLUGIN_OAUTH_CHANNEL, SESSION_ACTIVITY_CHANNEL, TASK_ACTIVITY_SNAPSHOT,
  SHARED_TASK_CAPABILITY, SHARED_TASK_RELAY_CAPABILITY, sharedTaskGuestPeer, sharedTaskHostPeer } from '@cindy/device-link';
import { parseTransportPayload } from '../../../packages/device-link/src/transport.ts';
import { isRemoteSubagentControlUpdateRequired } from '@cindy/maker-shared/agent-task';
import { controlPiSubagent } from '../../mobile/src/device-link/piSubagentControl.ts';
import { AgentNetWorkerSocket } from '@cindy/agent-net';
import { createSchedulerMcpServer } from '@cindy/mcps';
import { createPrivateNetwork, generateIdentity, issueCertificate } from '@cindy/agent-net-relay';
import { readDeviceLinkInvokeSourceDevice, readDeviceLinkModelSelectionOrigin } from '../../desktop/src/main/device-link/invoke-context.ts';
import { updateTrustedWolProxyMapForAccount } from '../../desktop/src/main/device-link/wolServiceCore.ts';
import { setRemoteBotSessionLookup } from '../../desktop/src/main/device-link/remoteBotSessionBoundary.ts';
import { readRemoteBotSessionAccess, readRemoteBotSessionAccessBatch } from '../../desktop/src/main/localDb/ipc/botRemoteSessionAccess.ts';
import { setSharedTaskDispatchHost } from '../../desktop/src/main/device-link/sharedTaskDispatch.ts';
import { getOfficialAgentNetPeerBase, parseAgentNetUdpPort } from '../../desktop/src/main/device-link/agentNetStunDiscovery.ts';
import { createHostDeviceLink, HOST_DISPATCH_PORTS_WHILE_HELD } from './device-link.ts';
import { createHostPiKernelProvider } from './agent/pi-kernel.ts';
import { createHostCompanionEntry } from './agent/companion-entry.ts';
import { createHostGroupEntry } from './agent/group-entry.ts';
import { BOT_GROUP_CHAT_PRIMITIVE, BOT_GROUP_EXECUTION_PRIMITIVE, BOT_GROUP_READ_ONLY_PRIMITIVE, BOT_GROUP_REMOTE_COLLECTION_ID } from '@cindy/maker-shared/botGroupChat';
import { createHostPiSubagentControl } from './agent/pi-subagent-control.ts';
import { createHostSessionHandoff } from './agent/session-handoff.ts';
import { createHostSessionControl } from './agent/session-control.ts';
import { createInteractionBroker } from './agent/interactions.mjs';
import { GhostGrantConfirmBridge } from '../../desktop/src/main/cindy-brain/ghostGrantConfirmBridge.ts';
import { GhostSetupInteractionBridge } from '../../desktop/src/main/cindy-brain/ghostSetupInteractionBridge.ts';
import { MAKER_PUSH } from '../../desktop/src/main/maker-ipc/channels.ts';
import { createInputQueue } from './agent/input-queue.mjs';
import { createHostScheduler } from './agent/scheduler.ts';
import { createHostScheduleAgentLocation } from './agent/scheduler-agent-location.ts';
import scheduleUnsupportedReceipts from './test-support/schedule-unsupported-receipts.json' with { type: 'json' };
import { createIpcError } from '../../desktop/src/shared/ipc-errors.ts';
import { createMainI18n } from '../../desktop/src/main/i18n.ts';
import { bindHostUiText } from './ui-text.ts';
import { configureUiText } from '../../desktop/src/main/uiText.ts';
import { setSessionOpeningModelAdmission } from '../../desktop/src/main/localDb/sessionOpening.ts';
import { readChatHistoryMessages } from '../../desktop/src/main/mcp-integrations/remoteChatHistory.ts';
import { createRemoteSessionHandoff } from '../../desktop/src/main/mcp-integrations/sessionHandoffRemote.ts';
import { createRemoteSessionControl } from '../../desktop/src/main/mcp-integrations/sessionControlRemote.ts';
import { createSchedulerRemoteDeps } from '../../desktop/src/main/mcp-integrations/schedulerDevices.ts';
import { validateRemoteTaskActionReceipt, verifyTaskActionReceiptRemotely } from '../../desktop/src/main/maker-ipc/remoteTaskActionReceipt.ts';
import { createHostWorktreeLifecycle } from './agent/worktree-lifecycle.ts';
import { createHostService } from './service.mjs';
import { createHostServer } from './server.mjs';
import { MCP_APPS_INVOKE } from '../../desktop/src/shared/mcpApps.ts';
import { createEventHub } from './events.mjs';
import { configureHostOwner } from './agent/claude-auth.mjs';
import { configureAppDataDir } from '../../desktop/src/main/userDataPath.ts';
import { ownerScopedPath } from '../../desktop/src/main/ownerContext.ts';
import { teammateWorkspaceDir } from '../../desktop/src/main/maker-ipc/botProjectMemory.ts';
import { bindModelGroupSession } from '../../desktop/src/main/model-groups/sessionBindings.ts';
import { writeAccountBindings } from '../../desktop/src/main/subscription-accounts/store.ts';
import { beginAppSessionBoundary, commitVolatileAppSession, ownerScopedUserDataPath } from '../../desktop/src/main/appSessionState.ts';
import { getControllerPlatform } from '../../desktop/src/main/device-link/controllerPlatform.ts';
import { getCurrentDbClientSnapshot, setCurrentDbClient, clearCurrentDbClient } from '../../desktop/src/main/localDb/client/current.ts';
import { createDbClientForHandle } from '../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { messageToCamel } from '../../desktop/src/main/localDb/mapper.ts';
import { startHostEventBridge } from '../../desktop/src/main/host-delegation.ts';
import { sessions, messages, taskTags, sessionTaskTags, orcaWorkers, orcaTeams, botSessionLinks, botProfiles, botProfileVersions, botDelegations, recentWorkdirs, projectAliases, schedules, scheduleRuns, scheduleSessionLatestRuns, agentInputQueueSnapshots, pluginTaskRequests } from '../../desktop/src/main/localDb/schema.ts';
import { readHostDeviceName } from './platform/machine-status.ts';
import { readHostSessionList, readHostSession } from './session-reads.ts';
import { publishAgentEvent } from './agent/turn-executor.mjs';
import { createHostContextRecoveryRollover } from './agent/context-recovery-assembly.ts';
import { createHostHistoryReader, dismissHostErrorMessage, readHostHistoryView, readHostWorkDetails, readMessagesAroundClientId, readMessagesList } from './agent/history.ts';
import { setHistoryWorkPageReader } from '../../desktop/src/main/device-link/historyViewPush.ts';
import { ackSessionTurnEndedDurable, markSessionTurnEnded, drainSessionActiveTurnWrites, setOnSessionTurnEndedPersisted } from '../../desktop/src/main/localDb/sessionActiveTurn.ts';
import * as broadcastTap from '../../desktop/src/main/device-link/broadcast-tap.ts';
import { redactEventForRenderer } from '../../desktop/src/main/maker-ipc/rendererEventRedaction.ts';
import { ServerApiError } from '../../desktop/src/main/serverApiClient.ts';
import { createInboundDispatch } from '../../desktop/src/main/device-link/dispatch.ts';
import { createInvokeRegistry } from '../../desktop/src/main/device-link/invokeRegistryCore.ts';
import { createRemoteControlAccess } from '../../desktop/src/main/device-link/remoteControlAccessCore.ts';
import * as botBoundary from '../../desktop/src/main/device-link/remoteBotSessionBoundary.ts';
import * as sharedTaskDispatch from '../../desktop/src/main/device-link/sharedTaskDispatch.ts';
import { registerSessionHandoffHandlers } from '../../desktop/src/main/maker-ipc/sessionHandoffCore.ts';
import { startClassicDeviceLinkRelay } from './test-support/classic-device-link-relay.mjs';

const waitFor = async condition => {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for the test relay');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
};

function loadMobileOutbox() {
  // Only the test imports Mobile's state machine. Resolve its Metro aliases
  // without changing the resolver for the Host and its other tests.
  const previous = process.env.TSX_TSCONFIG_PATH;
  process.env.TSX_TSCONFIG_PATH = fileURLToPath(new URL('../../mobile/tsconfig.json', import.meta.url));
  try {
    const loader = registerTsRequire({ namespace: 'host-mob-outbox-test' });
    try {
      return {
        ...loader.require('../../mobile/src/session/durableOutbox.ts', import.meta.url),
        ...loader.require('../../mobile/src/session/durableOutboxDelivery.ts', import.meta.url),
        ...loader.require('../../mobile/src/session/outboxHistoryConfirmation.ts', import.meta.url),
        ...loader.require('../../mobile/src/device-link/historyViewCapability.ts', import.meta.url),
      };
    } finally { loader.unregister(); }
  } finally {
    if (previous === undefined) delete process.env.TSX_TSCONFIG_PATH;
    else process.env.TSX_TSCONFIG_PATH = previous;
  }
}

// Real Node WebSockets + shared production client/dispatcher + SQLite. The local
// relay authenticates synthetic tokens and stamps src; it is NOT official-relay
// or physical iOS/Android acceptance, and does not make a model call.
const personalTelegramInvokes = () => [
  { channel: DL_TELEGRAM_STATUS_CHANNEL, args: [] },
  { channel: DL_TELEGRAM_SET_ONLINE_CHANNEL, args: [{ online: false, expectedAppId: '123' }] },
  { channel: REMOTE_RESOURCE_INVOKE_CHANNEL, args: [{
    client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: [] },
    collectionId: 'teammates', actionId: BOT_SETTINGS_ACTION_ID,
    input: { v: BOT_SETTINGS_PROTOCOL_VERSION, op: 'channels.im.listAdoptable' },
  }] },
];

const discordSettings = (op, args) => ({
  channel: REMOTE_RESOURCE_INVOKE_CHANNEL,
  args: [{
    client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: [] },
    collectionId: 'teammates', actionId: BOT_SETTINGS_ACTION_ID,
    input: { v: BOT_SETTINGS_PROTOCOL_VERSION, op, args },
  }],
});
const discordStatusOp = 'channels.im.personalDiscord.status';
const discordListOp = 'channels.im.personalDiscord.listChannels';
const discordEditOp = 'channels.im.personalDiscord.setChannelAccess';
const discordConnection = 'fixture-discord-connection';

test('headless dispatcher serves multiple clients and enforces owner and per-device revocation', async t => {
  const previousDeviceName = process.env.CINDY_HOST_DEVICE_NAME;
  const deviceName = 'Fixture cloud computer';
  process.env.CINDY_HOST_DEVICE_NAME = `  ${deviceName}  `;
  t.after(() => {
    if (previousDeviceName === undefined) delete process.env.CINDY_HOST_DEVICE_NAME;
    else process.env.CINDY_HOST_DEVICE_NAME = previousDeviceName;
  });
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-remote-'));
  configureAppDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: 'test-headless-owner' });
  const sqlite = new Database(':memory:');
  for (const table of [sessions, messages, taskTags, sessionTaskTags, orcaWorkers, orcaTeams, botSessionLinks, botProfiles, botProfileVersions, botDelegations, recentWorkdirs, projectAliases, schedules, scheduleRuns, scheduleSessionLatestRuns, agentInputQueueSnapshots, pluginTaskRequests]) {
    const columns = Object.values(getTableColumns(table)).map(column => {
      // Match the production prompt constraint when a controller omits it.
      const required = table === schedules && column.name === 'prompt' && column.notNull;
      return `"${column.name}" ${column.getSQLType()}${required ? ' NOT NULL' : ''}`;
    });
    sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${columns.join(',')})`);
  }
  sqlite.exec(`CREATE TABLE im_bindings (target_session_id TEXT);
    CREATE TABLE shared_task_events (shared_task_id TEXT, session_id TEXT, revision INTEGER,
      kind TEXT, terminal INTEGER, snapshot TEXT, recorded_at INTEGER,
      PRIMARY KEY (shared_task_id, kind, revision));
    INSERT INTO sessions(id,title,source,status,agent_kind,model,working_dir,workspace_kind,created_at,updated_at)
    VALUES ('task','Shared task','desktop','active','pi','fixture-model','/project','project',1,1)`);
  sqlite.exec(`INSERT INTO bot_profiles(id,display_name,description,avatar,avatar_color,status,current_version,created_at,updated_at)
    VALUES ('home-bot','Local label','','🤖','violet','active',1,1,2),
      ('away-bot','Away copy','','🤖','violet','active',1,1,2),
      ('unclaimed-bot','Unclaimed copy','','🤖','violet','active',1,1,2),
      ('disabled-bot','Disabled copy','','🤖','violet','active',1,1,2);
    INSERT INTO bot_profile_versions(id,bot_id,version,capabilities_json)
    VALUES ('home-bot-v1','home-bot',1,'{"projectMode":true}')`);
  const db = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
  // The in-memory fixture has no database filename for the production all-database scan.
  // Project the same current-database rows explicitly for the Worktree live-reference guard.
  db.readLocalWorktreeReferences = async () => {
    const rows = await db.drizzle.select({
      id: sessions.id, status: sessions.status, source: sessions.source,
      workingDir: sessions.workingDir, worktreePath: sessions.worktreePath,
    }).from(sessions);
    return rows.map(row => ({ ...row, currentDatabase: true }));
  };
  setCurrentDbClient(db, 'test-headless-owner');
  const hub = createEventHub();
  const clients = [];
  let host, hold, release, writes = 0, duplicateNext = false;
  const piKernelCalls = [];
  const piKernelManager = {
    state: async () => ({ currentVersion: '1.2.3', restartRequired: false,
      official: { release: null, checkedAt: null, error: false }, upstream: { release: null, checkedAt: null, error: false }, operation: null }),
    check: async () => ({ currentVersion: '1.2.3', restartRequired: false,
      official: { release: null, checkedAt: 1, error: false }, upstream: { release: null, checkedAt: null, error: false }, operation: null }),
    install: async request => { piKernelCalls.push(request); return request.version; },
  };
  let hostHello;
  let source;
  // Coexistence plan A: the refusal while a desktop uses the profile (null: not held).
  let held = null;
  let telegramStatus = { kind: 'idle' };
  let telegramOfflineCalls = 0;
  let discordWrites = 0;
  const discordStatus = { configured: true, status: { kind: 'connected' },
    appId: '222222222222222222', connectionId: discordConnection };
  const discordChannels = { connectionId: discordConnection, accessVersion: 2, online: true,
    guilds: [], access: { channels: [] } };
  const projectHold = 'HOST_PROFILE_IN_USE_BY_DESKTOP: project profile held for this test';
  // This part exercises the actual scheduled CRUD over the same relay. The separate
  // runtime smoke fires an Agent turn; only manual definitions are saved here.
  const cannotRun = () => { throw new Error('This fixture does not run an Agent'); };
  let scheduleAgentDevice;
  const scheduleAgentLocation = createHostScheduleAgentLocation(() => host);
  const scheduleRuntime = createHostScheduler({
    get agentLocation() { return scheduleAgentDevice && scheduleAgentLocation; },
    readyWaitMs: 50,
    teammateProjects: { readModelChain: async () => [], captureHome: cannotRun },
    schedulerQueue: () => ({ isSessionBusy: () => false, hasQueuedPrompt: () => false, enqueuePrompt: cannotRun }),
    profileHold: () => held, listProviders: async () => handoffProviders, agents: () => ['claude-code'],
    quietArchive: { lastUserActionAt: () => null, isBusy: () => false, hasPendingInput: () => false, publish: cannotRun },
    bootstrapSession: cannotRun,
    logger: {}, publish: event => hub.publish({ type: 'schedule_event', event }),
    onSessionCreated: cannotRun, broadcastSessionPatched: cannotRun,
    createMessage: cannotRun, rewindPersistedUserMessageAfterClear: cannotRun,
    touchUserSendInDb: cannotRun, wireSessionToIpc: cannotRun, isSessionInTurn: () => false,
    noteSilentStopUserSend: cannotRun, onSilentStopSettled: cannotRun,
    agentHandoffPending: { peek: cannotRun, consume: cannotRun },
  });
  await scheduleRuntime.start({ maker: {}, getDb: () => db.drizzle });
  let holdBeforeProjectWrite = false;
  let created = 0, appCalls = 0, oauthCalls = 0, piPrewarms = 0;
  const oauthCancelled = [];
  const modelChoices = [];
  t.after(async () => {
    clients.forEach(client => client.stop());
    await host?.stop();
    await scheduleRuntime.stop();
    await relay.close();
    clearCurrentDbClient(db); sqlite.close();
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(profile, { recursive: true, force: true });
  });
  let cutOutboxFrame = () => false;
  let outboxDisconnectSocket;
  const relay = await startClassicDeviceLinkRelay({
    dropFrame: (...args) => cutOutboxFrame(...args),
    notifyDisconnect: socket => socket === outboxDisconnectSocket,
    devices: ['host', 'legacy-host', 'ios', 'android', 'desktop', 'receipt-source', 'receipt-desktop', 'schedule-controller', 'observer'],
    onHello: (id, payload) => { if (id === 'host') hostHello = payload; },
    duplicateInvoke: () => { if (!duplicateNext) return false; duplicateNext = false; return true; },
  });
  const { sockets, url } = relay;
  const closedSessions = [];
  const metaPatches = [];
  const titleCalls = [];
  const insertMessage = sqlite.prepare(
    'INSERT INTO messages (id, session_id, client_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  );
  const outboxHistory = createHostHistoryReader({ running: () => false, live: () => [] });
  const outboxPending = [];
  const service = createHostService({
    profileHold: () => held,
    capabilities: async agentKind => ({ agentKind, ...scheduleRuntime.capabilities() }),
    historyView: (id, before, opts) => readHostHistoryView(outboxHistory, id, before, opts),
    // One USD and one CNY quote: the device-link v1 projection keeps only USD (usageHandlers.ts).
    modelPricing: async () => ({ xd: {
      'usd-model': { providerId: 'xd', modelId: 'usd-model', currency: 'USD', source: 'gateway', approximate: false, inputPerMtok: 3, outputPerMtok: 15 },
      'cny-model': { providerId: 'xd', modelId: 'cny-model', currency: 'CNY', source: 'gateway', approximate: false, inputPerMtok: 20, outputPerMtok: 80 },
    } }),
    providers: async () => ({ providers: [] }),
    executeTaskTags: async request => {
      assert.deepEqual(request, { action: 'list' });
      return { tags: [], sessions: [] };
    },
    setSessionEffort: async () => ({}),
    setSessionFastMode: async () => ({}),
    setSessionThinkingEnabled: async () => ({}),
    setSessionPermissionMode: async () => ({}),
    setSessionPlanMode: async () => ({}),
    listSessions: options => readHostSessionList(db.drizzle, options),
    getSession: id => readHostSession(db.drizzle, id),
    updateSession: async (id, patch, options) => { metaPatches.push({ id, patch, options }); return { id, ...patch }; },
    messagesList: (id, limit) => readMessagesList(id, { limit }),
    messagesAroundClientId: readMessagesAroundClientId,
    setSessionModel: async (id, model) => {
      if (model === 'release-refusal') throw holdError(releaseFailure());

      modelChoices.push({ id, model, origin: readDeviceLinkModelSelectionOrigin() });
      return { deferred: true };
    },
    input: {
      updateText: async (sessionId, clientId, text, opts) => ({ sessionId, clientId, text, opts }),
      setEditLock: async (sessionId, clientId, locked, opts) => ({ sessionId, clientId, locked, opts }),
      projection: async sessionId => ({
        sessionId, pendingQueue: sessionId === 'outbox-task' ? outboxPending : [],
        turnInProgress: false, clearBoundaryMs: null,
      }),
      enqueue: async (sessionId, item) => {
      writes++; source = readDeviceLinkInvokeSourceDevice();
      await hold;
        if (sessionId === 'outbox-task') {
          insertMessage.run(randomUUID(), sessionId, item.clientId, 'user', item.text, 200);
        }
      const projection = { sessionId, pendingQueue: [item], turnInProgress: false };
      hub.publish({ type: 'input_projection', sessionId, projection });
      return projection;
    } },
  });
  // The real lifecycle, with createWorktree recording what the channel asks of it.
  const worktreeCreates = [];
  const worktreeLifecycle = { ...createHostWorktreeLifecycle(profile), createWorktree: async (request, options) => {
    worktreeCreates.push({ request, options });
    return { ok: true, meta: { sessionId: request.sessionId, path: path.join(profile, 'created-worktree'),
      sourceBranch: request.sourceBranch } };
  } };
  const activeTurns = new Set(['status-running', 'status-waiting']);
  const settlingTurns = new Set();
  const broadcast = (channel, payload) => hub.publish({ ...payload,
    type: channel === MAKER_PUSH.INTERACTION_REQUEST ? 'interaction_request' : 'interaction_dismissed' });
  const fileConfirmation = new GhostGrantConfirmBridge({ broadcast });
  const setupBridge = new GhostSetupInteractionBridge({ broadcast });
  const interactions = createInteractionBroker({ hub });
  // Requests opened before the Device Link tracker subscribes are still waiting in their bridges.
  const fileGrant = { ghostId: 'fixture', ghostName: 'Fixture', lane: 'fs_write', items: [] };
  const coldFileDecision = fileConfirmation.request('status-file-cold', fileGrant);
  t.after(() => fileConfirmation.cleanupAll('session_closed'));
  const setup = { kind: 'plugin_setup', requestId: 'status-setup', revision: 1,
    ghost: { id: 'fixture', name: 'Fixture' }, steps: [] };
  let setupTargetChecks = 0;
  setupBridge.open('status-setup-cold', setup, () => {}, undefined, undefined, () => { setupTargetChecks++; return true; });
  const pendingQuestion = interactions.requestHost('status-waiting', { kind: 'permission', requestId: 'status-question' },
    new AbortController().signal, { isCurrent: () => true });
  t.after(() => interactions.dispose());

  const handoffQueue = [];
  // The production Host control factory is deliberately mounted on the real relay.
  // Its runtime and coordinator ports are deterministic, while task identity and
  // admission still come from the same SQLite row the Host uses in production.
  const controlItems = [];
  let controlQueueRestored = true;
  const controlMutations = [];
  let controlGeneration = 0;
  let controlPaused = false;
  let controlOwnerPaused = false;
  let controlWriteHolders = 0;
  const syncControlPause = () => {
    const held = controlOwnerPaused || controlWriteHolders > 0;
    if (held === controlPaused) return;
    controlPaused = held;
    controlMutations.push(held ? 'pause' : 'resume');
  };
  let controlTurnRunning = true;
  let beforeControlMetaRead;
  let controlProviderGroupBound = false;
  let controlProfile = { agentKind: 'pi', agentDeviceId: null, model: 'fixture-model',
    providerId: null, effort: null, fastMode: false };
  const controlLive = {
    agentKind: 'pi', capabilities: { sameTurnSteer: { supported: true } },
    isTurnRunning: () => controlTurnRunning, getTurnGeneration: () => 1,
    requestGracefulStop: async () => { controlMutations.push('stop-turn'); return { status: 'requested', turnGeneration: 1 }; },
    getTurnControlSnapshot: () => ({ turnGeneration: 1, gracefulStopState: 'none' }),
  };
  const controlCoordinator = {
    ensureQueueRestored: async () => { controlQueueRestored = true; },
    isQueueRestored: () => controlQueueRestored,
    getQueueControlSnapshot: () => ({ pendingQueue: [...controlItems] }),
    getQueueInspection: () => controlItems.map((item, position) => ({ queuedMessageId: item.clientId, position,
      source: 'session', sourceLabel: null, enqueuedAtMs: null, content: item.text, consuming: false })),
    getQueueInspectionIfRestored: () => controlQueueRestored ? controlCoordinator.getQueueInspection() : null,
    getAcceptedInputProvenance: () => null, isActiveInputOwnerContinuation: () => false,
    hasQueuedItemWhere: (_id, match) => controlItems.some(match),
    replaceQueuedMessage: (_id, clientId, next) => { const index = controlItems.findIndex(item => item.clientId === clientId);
      if (index < 0) return false; controlItems[index] = next; controlMutations.push('queue-update'); return true; },
    updateText: (_id, clientId, text, _a, _b, _c, finalize) => { const index = controlItems.findIndex(item => item.clientId === clientId);
      if (index >= 0) controlItems[index] = finalize({ ...controlItems[index], text, persistedContent: text }); },
    remove: (_id, clientId) => { const index = controlItems.findIndex(item => item.clientId === clientId);
      if (index >= 0) { controlItems.splice(index, 1); controlMutations.push('queue-cancel'); } },
    getProjection: () => ({ queueEditLocks: [], steeringQueueClientIds: [] }),
    isQueuePaused: () => false,
    steerControlInput: async () => { controlMutations.push('queue-steer'); return 'steered'; },
    move: (_id, clientId, targetIndex) => { const index = controlItems.findIndex(item => item.clientId === clientId);
      if (index >= 0) { controlItems.splice(targetIndex, 0, controlItems.splice(index, 1)[0]); controlMutations.push('queue-move'); } },
    // Two holders share the execution lock (#15052): the owner's pause and in-flight writes.
    setExecutionPaused: (_id, paused) => { controlOwnerPaused = paused; syncControlPause(); },
    setInputWritePause: (_id, active) => {
      controlWriteHolders = Math.max(0, controlWriteHolders + (active ? 1 : -1));
      syncControlPause();
    },
    isExecutionPaused: () => controlPaused, getQueueBlockAfterResume: () => undefined,
    resume: () => {}, retryLastErrorWithOutcome: async () => { controlMutations.push('retry'); return { outcome: 'resumed' }; },
  };
  const controlInput = {
    profileHoldReason: () => held, profileHoldGeneration: () => 0,
    assertOrcaDispatchAllowed: () => { if (held) throw holdError(held); },
    orcaCoordinator: () => controlCoordinator,
    sessionControlCommand: async (_id, operation, options) => {
      const result = await operation(controlCoordinator);
      if (options?.resumeInteractions && result?.ok === true) controlMutations.push('interaction-resume');
      return result;
    },
    compactControl: async () => { controlMutations.push('compact'); return { noop: false }; },
    steer: async (_id, item) => { controlMutations.push('steer'); return true; },
  };
  const controlRuntime = {
    readSessionRuntimeProfiles: async () => ({ baseline: controlProfile, effective: controlProfile,
      control: { generation: controlGeneration, lastRouteChange: null }, pendingMutation: null }),
    readSessionRuntimeFallbackSettings: () => ({ enabled: false }),
    commitSessionPermissionModeForControl: async () => {},
    setSessionRuntimeForControl: async ({ patch, expectedGeneration, beforeMutation }, check) => {
      check(); await beforeMutation?.(); check();
      if (expectedGeneration !== undefined && expectedGeneration !== controlGeneration)
        return { ok: false, errorCode: 'CONFLICT', message: 'Runtime generation changed' };
      controlProfile = { ...controlProfile, ...patch };
      controlGeneration++;
      controlMutations.push('set-runtime');
      return { ok: true, status: 'applied', generation: controlGeneration,
        effectiveProfile: controlProfile, pendingMutation: null };
    },
  };
  const control = createHostSessionControl({ input: controlInput, runtime: controlRuntime,
    getMaker: () => ({ getSessionMeta: async id => {
      beforeControlMetaRead?.();
      if (id === 'acp-control') return { ...controlProfile, agentKind: 'acp', permissionMode: 'ask' };
      return ['task', 'worker-control', 'proxy-control', 'deleted-control', 'deleted-with-error'].includes(id) ? { ...controlProfile, permissionMode: 'ask' } : null;
    },
      getSession: id => id === 'task' ? controlLive : null }),
    getLiveActivity: id => host?.getSessionActivitySnapshot(id) ?? null,
    isSelfDeviceId: id => id === 'host',
    getKnownDeviceName: id => host?.getKnownDeviceName(id) ?? null,
    readProviderGroupBinding: () => controlProviderGroupBound,
    assertLocalOrcaExecution: async () => {},
  });
  const piSubagentControls = [];
  const piResumes = [];
  const piLiveStops = [];
  let holdDuringPiResume = false;
  let piOwner = { id: 'first-account' };
  let piHoldGeneration = 0;
  let changePiOwnerAfterDiscovery = false;
  let changePiGenerationAfterDiscovery = false;
  let hidePiRunAfterDiscovery = false;
  const piRun = { version: 1, runId: 'child-run', taskId: 'child-run', parentSessionId: 'task',
    runnerInstanceId: 'fixture-runner', state: 'running', startedAt: 1, updatedAt: 1,
    tasks: [{ childId: 'child-1', status: 'running' }] };
  const piSubagentControl = createHostPiSubagentControl({
    getUserDataDir: () => profile,
    getLiveSession: () => ({ agentKind: 'pi',
      resumeBackgroundTask: async (taskId, message, childId, assertWriteAuthority) => {
        if (holdDuringPiResume) held = projectHold;
        assertWriteAuthority?.();
        piResumes.push([taskId, message, childId]);
      },
      stopBackgroundTask: async taskId => { piLiveStops.push(taskId); } }),
    currentOwner: () => piOwner,
    profileHoldGeneration: () => piHoldGeneration,
    profileHoldReason: () => held,
    runtimeReady: () => true,
    boundaryPending: () => false,
    listRuns: async () => {
      if (changePiOwnerAfterDiscovery) piOwner = { id: 'changed-account' };
      if (changePiGenerationAfterDiscovery) piHoldGeneration++;
      return hidePiRunAfterDiscovery ? [] : [piRun];
    },
    controlRuns: async (root, runId, action, options) => {
      options.beforeMailboxWrite();
      piSubagentControls.push({ root, runId, action, message: options.message, childId: options.childId });
      return 1;
    },
  });
  let enqueueHandoff = async (id, item, handoff) => {
    const target = await handoff.validateTarget();
    if (!target.ok) return target;
    await handoff.taskActionDeliveryGuard();
    handoffQueue.push({ id, item, handoff });
    return target;
  };
  let holdAfterHandoffCreation;
  const handoffProviders = [{
    id: 'fixture-provider', name: 'Fixture provider', connected: true, source: 'user', agents: ['claude-code'],
    routing: { 'claude-code': { authStrategy: 'api-key' } },
    models: { 'claude-code': [{ id: 'fixture-model', name: 'Fixture model', efforts: [] }] },
  }, {
    id: 'selected-provider', name: 'Selected provider', connected: true, source: 'user', agents: ['claude-code'],
    routing: { 'claude-code': { authStrategy: 'api-key' } },
    models: { 'claude-code': [{ id: 'fixture-model', name: 'Fixture model', efforts: [] }] },
  }];
  // Model-service IO is synthetic. The Host adapter still performs repository
  // model checks, real session opening, SQLite writes and queue admission.
  setSessionOpeningModelAdmission(async body => body);
  let chatDeviceId = 'host';
  let companionDeviceId = 'host';
  let companionHome = true;
  let homeClock = 0;
  let companionProfileHoldGeneration = 0;
  let officialTelegram;
  let homeBotDeviceId = 'host';
  let onChatActors = () => {};
  const chatRoutes = [];
  const companionEntry = createHostCompanionEntry({ selfDeviceId: () => companionDeviceId,
      profileHoldGeneration: () => companionProfileHoldGeneration, profileHeld: () => held !== null, now: () => homeClock,
      request: async route => {
      chatRoutes.push(route);
      if (route === '/me') return { actor: { id: 'human' }, deviceId: chatDeviceId, capabilities: { companionHome } };
      if (route === '/actors') { await onChatActors(); return [
        { id: 'actor-home', kind: 'bot', externalId: 'home-bot', name: 'Home buddy', homeDeviceId: homeBotDeviceId },
        { id: 'actor-away', kind: 'bot', externalId: 'away-bot', name: 'Away buddy', homeDeviceId: 'laptop' },
        { id: 'actor-unclaimed', kind: 'bot', externalId: 'unclaimed-bot', name: 'Unclaimed buddy', homeDeviceId: null },
        { id: 'actor-disabled', kind: 'bot', externalId: 'disabled-bot', name: 'Disabled buddy', homeDeviceId: 'host', disabled: true },
      ]; }
      assert.fail(`unexpected synthetic Chat Server route ${route}`);
    } });
  const groupId = '10000000-0000-4000-8000-000000000001';
  const humanId = '10000000-0000-4000-8000-000000000002';
  const otherHumanId = '10000000-0000-4000-8000-000000000006';
  const assistantId = '10000000-0000-4000-8000-000000000007';
  const botIds = ['10000000-0000-4000-8000-000000000003', '10000000-0000-4000-8000-000000000004'];
  const messageId = '10000000-0000-4000-8000-000000000005';
  const groupRoom = { id: groupId, kind: 'group', state: 'joined', name: 'G1 fixture group', archived: false,
    created_at: '2026-11-01T00:00:00.000Z', updated_at: '2026-11-01T00:00:01.000Z', revision: 1,
    response_mode: 'all', speaking_mode: 'auto', head: '1' };
  const groupMembers = [
    { id: humanId, kind: 'human', name: 'Fixture human', state: 'joined', role: 'owner', ownerActorId: humanId },
    { id: botIds[0], kind: 'bot', name: 'Home buddy', state: 'joined', role: 'member', ownerActorId: humanId },
    { id: botIds[1], kind: 'bot', name: 'Away buddy', state: 'joined', role: 'member', ownerActorId: humanId },
    { id: assistantId, kind: 'bot', name: 'Group Cindy', state: 'joined', role: 'member', ownerActorId: humanId, assistant: true },
  ];
  const groupMessages = [{ id: messageId, seq: '1', authorId: humanId, author: { kind: 'human', name: 'Fixture human' },
    content: [{ type: 'text', text: 'Fixture timeline row' }], createdAt: '2026-11-01T00:00:01.000Z', deleted: false },
  { id: '10000000-0000-4000-8000-000000000008', seq: '2', authorId: assistantId,
    author: { kind: 'bot', name: 'Group Cindy' }, origin: 'bot', createdAt: '2026-11-01T00:00:02.000Z', deleted: false,
    content: [{ type: 'card', namespace: 'cindy.group-assistant', schemaRevision: 1,
      fallback: 'Private computer availability', data: { type: 'executor_unavailable', requesterId: otherHumanId, reason: 'offline' } }] }];
  const groupWrites = [];
  const groupReads = [];
  let hasGroupViewer;
  let beforeGroupSnapshot = async () => {};
  let canRegister = true;
  const groupRequest = async (route, _signal, method = 'GET', body, actorId) => {
    if (method !== 'GET') { groupWrites.push({ route, method, body, actorId });
      return route === '/conversations' ? { id: groupId } : {}; }
    groupReads.push(route);
    if (route === '/me') return { actor: { id: humanId }, groupAssistantActorId: assistantId,
      capabilities: { groupMemberInvites: 1, groupNotificationSettings: 1, groupAssistant: 1 } };
    if (route === '/actors') return [
      { id: botIds[0], kind: 'bot', externalId: 'home-bot', name: 'Home buddy', homeDeviceId: 'host' },
      { id: botIds[1], kind: 'bot', externalId: 'away-bot', name: 'Away buddy', homeDeviceId: 'desktop' },
    ];
    if (route === '/conversations?limit=100') {
      await new Promise(resolve => setTimeout(resolve, 20));
      return [groupRoom];
    }
    if (route === `/conversations/${groupId}/snapshot`) { await beforeGroupSnapshot(); return { room: groupRoom, members: groupMembers,
      messages: groupMessages, cursor: '1', reads: [{ thread_key: 'main', read_seq: '0' }] }; }
    if (route === `/conversations/${groupId}/messages?limit=100`) return groupMessages;
    assert.fail(`unexpected group route ${route}`);
  };
  const hostOptions = { profileDir: profile, worktree: worktreeLifecycle, version: 'test', getWsUrl: () => url,
    readMachineStatus: () => assert.fail('Session status must not query machine status'),
    sessionInTurn: (id, options) => activeTurns.has(id) && !(options?.excludeSettling && settlingTurns.has(id)),
    hasPendingInteraction: id => interactions.hasPending(id) || fileConfirmation.pendingSnapshots(id).length > 0
      || setupBridge.pendingSnapshots(id).length > 0,
    companionEntry,
    piKernel: createHostPiKernelProvider({ manager: piKernelManager, assertRead: () => {}, assertWrite: () => {} }),
    groupEntry: (captureAccess, hasViewer) => {
      hasGroupViewer = hasViewer;
      return createHostGroupEntry({ captureAccess, hasViewer, request: groupRequest,
        profileHoldGeneration: () => companionProfileHoldGeneration, profileHeld: () => held !== null,
        changed: groupId => hub.publish({ type: 'group_resource_changed', groupId }) });
    },
    getToken: async () => 'synthetic-host', canRegister: () => canRegister,
    telegram: {
      source: () => ({
        getStatus: () => telegramStatus,
        async goOffline() {
          telegramOfflineCalls++;
          telegramStatus = { ...telegramStatus, kind: 'offline' };
        },
      }),
      listAdoptable: async () => ({ bots: [
        { channel: 'telegram', identity: '@fixture_bot' },
        { channel: 'feishu', identity: 'fixture_lark_app', service: 'lark' },
      ] }),
      officialStatus: () => officialTelegram,
    },
    discord: () => ({
      readStatus: () => discordStatus,
      listChannels(connectionId) {
        if (connectionId !== discordConnection) throw createIpcError('PRECONDITION_FAILED', 'Discord connection changed');
        return discordChannels;
      },
      async setChannelAccess(connectionId, access, assertAllowed) {
        assertAllowed();
        this.listChannels(connectionId);
        discordWrites++;
        discordChannels.access = access;
        return discordChannels;
      },
    }),
    sessionHandoff: isSelfDeviceId => createHostSessionHandoff({
      input: {
        profileHoldReason: () => held, profileHoldGeneration: () => companionProfileHoldGeneration,
        enqueue: (...args) => enqueueHandoff(...args),
      },
      worktree: worktreeLifecycle, isSelfDeviceId, readProviders: async () => handoffProviders,
      captureCompanionDelivery: async botId => {
        const proof = await companionEntry.verifyLocalHome(botId);
        if (!proof) return null;
        return () => {
          if (homeBotDeviceId !== proof.deviceId) throw createIpcError('PRECONDITION_FAILED', 'Home changed');
        };
      },
      sessionControl: control,
      agents: () => ['claude-code'], hasCindyAiApiKey: () => false,
      assertProviderExecutionSupported() {},
      broadcastCreated: sessionId => {
        if (sessionId === holdAfterHandoffCreation) held = projectHold;
        hub.publish({ type: 'session_changed', action: 'create', sessionId });
      },
    }),
    invoke: service, subscribe: hub.subscribe,
    schedules: scheduleRuntime.operations,
    listAccountDeviceViews: async () => ({ devices: scheduleAgentDevice ? [scheduleAgentDevice] : [] }),
    piSubagent: piSubagentControl,
    send: async (sessionId, message, createOpts, sendOpts) => ({ accepted: true, sessionId, message, createOpts, sendOpts }),
    assertRemoteInputControlBoundary: async () => ({ expectedClearBoundaryMs: null, expectedInputGeneration: 0 }),
    setExtraDirs: async (sessionId, dirs) => ({ dirs, rejectedCount: 0, changed: true }),
    publish: event => hub.publish(event),
    isBusyForProjectArchive: () => {
      if (holdBeforeProjectWrite) held = projectHold;
      return false;
    },
    onProjectTaskStatus: (sessionId, status) => hub.publish({ type: 'session_changed', sessionId, status, patch: { status } }),
    preparePiSkillRuntime: async (id, dir, route) => {
      piPrewarms++;
      assert.equal(id, 'task'); assert.equal(dir, '/project');
      if (route) assert.deepEqual(route, { model: 'pi-test', nextInputChars: 45_000 });
    },
    createRuntimeSession: async () => {
      created++;
      throw new Error('Not part of this transport test');
    },
    closeRuntimeSession: async id => { closedSessions.push(id); },
    disableShareAvailability: async () => { throw new Error('This fixture owns no standby grants'); },
    profileHold: () => held,
    isSessionClaimed: async sessionId => {
      const rows = await db.drizzle.select({ id: sessions.id }).from(sessions).where(eq(sessions.id, sessionId)).limit(1);
      return rows.length > 0;
    },
    mcpApps: { invoke: async () => { appCalls++; return {}; }, releaseCaller: async () => {} },
    autoTitle: {
      generateTitle: async req => { titleCalls.push(['generate', req]); return { title: 'Gen title' }; },
      regenerateTitle: async req => { titleCalls.push(['regenerate', req]); return { title: 'Regen title' }; },
    },
    requestPluginOauth: async () => { oauthCalls++; return { ok: true }; },
    invalidatePluginOauth: peer => { oauthCancelled.push(peer ?? 'all'); },
  };
  // Drive settings through the Host API in this fixture. The external settings poll
  // can close the relay while the resource tests simulate a temporary login loss.
  t.mock.timers.enable({ apis: ['setInterval'] });
  try {
    host = createHostDeviceLink(hostOptions);
  } finally {
    t.mock.timers.reset();
  }
  assert.equal(host.state().enabled, false);
  assert.equal(sockets.has('host'), false);
  await host.setEnabled(true);
  await waitFor(() => host.state().status === 'online');
  async function startClient(id) {
    const client = new DeviceLinkClient({ getWsUrl: () => url, getToken: async () => `synthetic-${id}`,
      getHello: () => ({ deviceName: id, platform: id === 'ios' || id === 'android' ? id : 'darwin', appVersion: 'test', remoteControlEnabled: false }),
      createWebSocket: (address, headers) => new WebSocket(address, { headers }),
    });
    client.start();
    await waitFor(() => client.getStatus() === 'online');
    return client;
  }
  async function connect(id) {
    const client = await startClient(id);
    await client.openLink('host', { controllerName: id, protocolVersion: PROTOCOL_VERSION, appVersion: 'test',
      ...(id === 'ios' ? { capabilities: [CONTROLLER_CAPABILITY_EXACT_MESSAGE_NOT_FOUND_V1] } : {}) });
    // The first invocation uses one of the last registered ordinary handlers (no startup delay).
    // Assigning old-peer "unsupported" here would survive the end of startup in a controller cache.
    const first = await client.invoke('host', { channel: 'maker:session:prewarm', args: ['task', {}] });
    assert.deepEqual(first, { ok: true, result: { accepted: false } });
    const reply = await client.invoke('host', { channel: 'local-db:sessions:list', args: [] });
    assert.equal(reply.ok, true, JSON.stringify(reply));
    assert.deepEqual(reply.result.map(row => row.id), ['task']);
    return client;
  }
  // Integration, architecture-invariants §5. Exercise the Node Host registry from a background owner link.
  await t.test('serves live and persisted sidebar statuses through a background owner link', async t => {
    const observer = await startClient('observer');
    t.after(() => observer.stop());
    const accepted = await observer.openLink('host', { controllerName: 'observer', protocolVersion: PROTOCOL_VERSION,
      appVersion: 'test', capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1] });
    assert.ok(accepted.capabilities?.includes(DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1));
    const channel = 'local-db:sessions:get-many';
    const status = ids => observer.invoke('host', { channel, args: [{ projection: 'sidebar-status', ids }] }, undefined,
      { noResultCache: true, background: true });
    const expectStatus = async (id, expected) => assert.deepEqual(await status([id]), {
      ok: true, result: { sessions: [{ id, status: expected }] },
    });
    sqlite.exec('SAVEPOINT sidebar_status');
    try {
      sqlite.exec(`INSERT INTO sessions(id,source,status,workspace_kind,hidden_at) VALUES
          ('status-running','desktop','active','project',NULL), ('status-waiting','desktop','active','dialogue',NULL),
          ('status-hidden','desktop','active','dialogue',1), ('status-error','desktop','active','dialogue',NULL),
          ('status-done','scheduler','active','dialogue',NULL), ('status-live','desktop','active','dialogue',NULL),
          ('status-file-cold','desktop','active','dialogue',NULL), ('status-setup-cold','desktop','active','dialogue',NULL);
        INSERT INTO messages(session_id,role,content,created_at) VALUES ('status-error','error','private fixture detail',10);
        INSERT INTO schedules(id,source,prompt) VALUES ('user-schedule','user','Test only');
        -- The latest mapped success recovers the older failure. Its legacy zero timestamp counts as unread.
        INSERT INTO schedule_runs(id,schedule_id,session_id,fired_at,status,read_at) VALUES
          ('previous-run','user-schedule','status-done',5,'failed',NULL),
          ('unread-run','user-schedule','status-done',10,'success',0);
        INSERT INTO schedule_session_latest_runs(session_id,run_id) VALUES ('status-done','unread-run');
        UPDATE sessions SET status='archived', last_turn_ended_at=20 WHERE id='task';`);
      assert.deepEqual(await status(['status-waiting', 'status-hidden', 'missing', 'status-running', 'task', 'status-error', 'status-done', 'task']), {
        ok: true, result: { sessions: [
          { id: 'status-waiting', status: 'awaiting' }, { id: 'status-running', status: 'running' },
          { id: 'task', status: 'idle' }, { id: 'status-error', status: 'error' }, { id: 'status-done', status: 'done' },
        ] },
      });
      sqlite.prepare("UPDATE schedule_runs SET read_at=20 WHERE id='unread-run'").run();
      await expectStatus('status-done', 'idle');
      await expectStatus('status-file-cold', 'awaiting');
      fileConfirmation.cleanupForSession('status-file-cold', 'session_aborted');
      await coldFileDecision;
      await expectStatus('status-file-cold', 'idle');
      assert.equal(setupTargetChecks, 0, 'queries for other sessions must not check this setup target');
      setRemoteBotSessionLookup(null);
      try {
        const unavailable = await status(['status-setup-cold']);
        assert.equal(setupTargetChecks, 0, 'a status read must wait for visibility before evaluating a setup target');
        assert.match(unavailable.error?.message ?? '', /^\[PRECONDITION_FAILED\]/);
      } finally {
        setRemoteBotSessionLookup(readRemoteBotSessionAccess, readRemoteBotSessionAccessBatch);
      }
      await expectStatus('status-setup-cold', 'awaiting');
      assert.ok(setupTargetChecks > 0);
      setupBridge.close(setup.requestId, 'cancelled');
      await expectStatus('status-setup-cold', 'idle');
      activeTurns.add('status-live');
      hub.publish({ sessionId: 'status-live', event: { type: 'status', data: { isRunning: true } } });
      const fileDecision = fileConfirmation.request('status-live', fileGrant);
      await expectStatus('status-live', 'awaiting');
      fileConfirmation.cleanupForSession('status-live', 'session_aborted');
      await fileDecision;
      await expectStatus('status-live', 'running');
      setupBridge.open('status-live', setup, () => {});
      await expectStatus('status-live', 'awaiting');
      // The completed setup card remains visible briefly after the runtime resumes.
      setupBridge.update({ ...setup, revision: 2, terminal: true });
      setupBridge.complete(setup.requestId);
      await expectStatus('status-live', 'running');
      setupBridge.close(setup.requestId, 'completed');
      // An explicit read can also arrive before the queue finishes settling the turn.
      settlingTurns.add('status-live');
      hub.publish({ sessionId: 'status-live', event: { type: 'done', data: {} } });
      hub.publish({ sessionId: 'status-running', event: { type: 'error', data: { message: 'fixture error', isTerminal: true } } });
      assert.deepEqual(await status(['status-live', 'status-running']), { ok: true, result: { sessions: [
        { id: 'status-live', status: 'done' }, { id: 'status-running', status: 'error' },
      ] } });
      await host.acknowledgeSessionRead('status-live', 'explicit');
      await expectStatus('status-live', 'idle');
      settlingTurns.delete('status-live');
      activeTurns.delete('status-live');
      const oversized = await status(Array(201).fill('task'));
      assert.match(oversized.error?.message ?? '', /^\[INVALID_PARAMS\]/);
      const legacy = await observer.invoke('host', { channel, args: [['task']] });
      assert.equal(legacy.error?.code, 'CHANNEL_NOT_ALLOWED', 'legacy clients fall back to their existing single-session reads');
      assert.deepEqual(host.state().controllers, []);
    } finally {
      interactions.respond('status-waiting', 'status-question', { behavior: 'deny' });
      await pendingQuestion;
      await host.acknowledgeSessionRead('status-running', 'explicit');
      sqlite.exec('ROLLBACK TO sidebar_status; RELEASE sidebar_status');
    }
  });
  for (const id of ['ios', 'android', 'desktop']) clients.push(await connect(id));
  // The real desktop controller probes this capability before every runtime/queue action.
  // The old Host has the handoff channel but omitted the complete control service.
  const controlCapability = await clients[2].invoke('host', {
    channel: DL_SESSION_HANDOFF_CHANNEL, args: [{ action: 'task-action-capability' }],
  });
  assert.equal(controlCapability.result?.sessionControlVersion, 1);
  // Production entry: both controller platforms invoke Host handlers over Device Link.
  // Without the Node registration even listing the new definition was denied.
  const scheduleCall = (peer, action, ...args) => peer.invoke('host', { channel: 'maker:schedule:' + action, args });
  const draft = {
    name: 'Cloud device timer', prompt: 'Test only', kind: 'cron', cronExpr: '0 9 * * *', timezone: 'UTC',
    recurring: true, manual: true, agentKind: 'claude-code', workingDir: profile,
    useWorktree: false, notify: { desktop: false, feishu: false },
  };
  const scheduleCreated = await scheduleCall(clients[0], 'create', draft);
  assert.equal(scheduleCreated.ok, true, JSON.stringify(scheduleCreated));
  held = projectHold;
  const scheduleHeld = await scheduleCall(clients[0], 'create', { ...draft, name: 'Must not persist while held' });
  assert.equal(scheduleHeld.ok, false);
  assert.deepEqual(scheduleHeld.error, { code: 'IPC_ERROR', message: `[PRECONDITION_FAILED] ${projectHold}` });
  held = null;
  assert.equal((await scheduleCall(clients[0], 'list')).result.some(row => row.name === 'Must not persist while held'), false);
  const scheduleId = scheduleCreated.result.id;
  // Replayed by both controller suites. Pin the actual wire replies from
  // Host CRUD so the clients cannot pass against an invented error message.
  const notificationDenied = await scheduleCall(clients[0], 'create', {
    ...draft, name: 'Must not persist desktop notifications', notify: { desktop: true, feishu: false },
  });
  const remoteAgentDenied = await scheduleCall(clients[0], 'update', scheduleId, {
    agentDeviceId: 'other-device', model: 'fixture-model', providerId: 'fixture-provider',
  });
  const boundModelDenied = await scheduleCall(clients[0], 'create', {
    ...draft, name: 'Must not persist bound model override', targetSessionId: 'task',
    modelAgentKind: 'pi', model: 'fixture-model',
  });
  assert.deepEqual([notificationDenied, remoteAgentDenied, boundModelDenied], [
    { ok: false, error: { code: 'IPC_ERROR', message: scheduleUnsupportedReceipts['desktop-notifications'] } },
    { ok: false, error: { code: 'IPC_ERROR', message: scheduleUnsupportedReceipts['agent-location'] } },
    { ok: false, error: { code: 'IPC_ERROR', message: scheduleUnsupportedReceipts['bound-model-selection'] } },
  ]);
  const { result: schedulesAfterRefusals } = await scheduleCall(clients[0], 'list');
  assert.equal(schedulesAfterRefusals.some(row => row.name === 'Must not persist desktop notifications'), false);
  assert.equal(schedulesAfterRefusals.some(row => row.name === 'Must not persist bound model override'), false);
  assert.equal(schedulesAfterRefusals.find(row => row.id === scheduleId).agentDeviceId, undefined);

  const refusalKey = 'logic.errors.scheduleDesktopNotificationUnsupported';
  const controllerI18n = createMainI18n(() => ['zh-CN']);
  const notificationRefusal = controllerI18n.t(refusalKey);
  assert.notEqual(notificationRefusal, refusalKey);
  const scheduleUpdated = await scheduleCall(clients[2], 'update', scheduleId, { name: 'Updated cloud device timer' });
  assert.equal(scheduleUpdated.ok, true, JSON.stringify(scheduleUpdated));
  const desktopScheduler = createSchedulerRemoteDeps({
    captureAccess: () => () => {},
    listDevices: async () => [],
    translate: key => controllerI18n.t(key),
    invoke: (deviceId, channel, args, options) => {
      options?.preSend?.();
      return clients[2].invoke(deviceId, { channel, args });
    },
  });
  // Regression from #13806 US Host acceptance. Exercise the real Desktop Agent
  // tool and adapter over the existing Device Link WebSocket/SQLite fixture.
  // Raw Host CRUD above could not catch a bad MCP default or a misclassified receipt.
  const desktopSchedulerTools = createSchedulerMcpServer({
    getScheduler: () => assert.fail('a remote call must not use the local scheduler'),
    remote: desktopScheduler,
  }).hostTools;
  t.after(() => desktopSchedulerTools.close());
  const { notify: _notify, ...toolDraft } = draft;
  const createFromDesktopAgent = async input => {
    const result = await desktopSchedulerTools.call('schedule_create', { ...toolDraft, ...input, device: 'host' });
    return JSON.parse(result.content[0].text);
  };
  await t.test('Desktop Agent defaults can create a one-shot on a cloud device', async () => {
    const created = await createFromDesktopAgent({
      name: 'Remote default notifications', recurring: false, manual: false, intervalMs: 600_000,
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    const stored = await scheduleCall(clients[2], 'get', created.data.id);
    assert.equal(stored.result?.notify.desktop, false);
    assert.equal(stored.result?.notify.feishu, false);
    assert.equal(stored.result?.recurring, false);
    assert.equal((await scheduleCall(clients[2], 'delete', created.data.id)).ok, true);
  });
  // Production controller MCP, Host scheduler, and outbound model catalog
  // share one isolated relay; the controller and executor have different IDs.
  await t.test('cloud schedules save and read back the selected Agent computer over Device Link', async () => {
    const peerId = 'receipt-desktop';
    const executor = new DeviceLinkClient({ getWsUrl: () => url, getToken: async () => 'synthetic-' + peerId,
      getHello: () => ({ deviceName: peerId, platform: 'darwin', appVersion: 'test', remoteControlEnabled: true }),
      createWebSocket: (address, headers) => new WebSocket(address, { headers }),
    });
    const readDeviceLinkSettings = () => ({
      remoteControlEnabled: true, remoteDesktopEnabled: false, revokedControllers: [],
      disabledControlDeviceIds: [], lastKnownDeviceNames: {}, keepAwake: false,
    });
    const registry = createInvokeRegistry();
    registry.register('maker:provider:list', () => ({
      providers: handoffProviders.map(provider => ({ ...provider, remoteInvocationEnabled: true })),
    }));
    const dispatch = createInboundDispatch({
      app: { getVersion: () => 'test' }, readDeviceLinkSettings,
      ...createRemoteControlAccess({ readDeviceLinkSettings }),
      ...botBoundary, ...sharedTaskDispatch, broadcastTap, setBroadcastTapListener: () => {},
      hasLocalChannel: registry.has, dispatchLocalInvoke: registry.dispatch,
    });
    let virtualWorkspace = true;
    const pollEntered = Promise.withResolvers();
    const pollReply = Promise.withResolvers();
    dispatch.setRemoteAgentHandler({
      handle: async (peer, request) => {
        assert.equal(peer, 'host');
        if (request.op === 'poll') {
          pollEntered.resolve();
          return pollReply.promise;
        }
        assert.equal(request.op, 'caps');
        return { version: 1, maxRuns: 4, uploadChunkBytes: 64 * 1024, maxPayloadBytes: 4 * 1024 * 1024,
          virtualWorkspace, agents: [{ kind: 'claude-code', available: true }] };
      },
    });
    const off = dispatch.wireInboundDispatch(executor);
    executor.start();
    try {
      await executor.waitUntilOnline(4000);
      scheduleAgentDevice = { deviceId: peerId, name: 'Fixture executor', platform: 'darwin',
        online: true, remoteControlEnabled: true };
      virtualWorkspace = false;
      const oldModels = await scheduleRuntime.mcp.listModels({ agent: 'claude-code', agentDeviceId: peerId });
      assert.equal(oldModels.errorCode, 'UNSUPPORTED_CAPABILITY');
      virtualWorkspace = true;
      const models = await scheduleRuntime.mcp.listModels({ agent: 'claude-code', agentDeviceId: peerId });
      assert.equal(models.ok, true);
      assert.equal(models.claude_code[0].providers[0].id, 'fixture-provider');
      const result = await createFromDesktopAgent({
        name: 'Cloud timer using a third computer', agentKind: 'claude-code',
        modelAgentKind: 'claude-code', modelAgentDeviceId: peerId,
        model: 'fixture-model', providerId: 'fixture-provider',
      });
      assert.equal(result.ok, true, JSON.stringify(result));
      const id = result.data.id;
      const get = async () => (await scheduleCall(clients[2], 'get', id)).result;
      assert.equal((await get()).modelAgentDeviceId, peerId);
      assert.equal((await get()).providerId, 'fixture-provider');
      const edited = await scheduleCall(clients[2], 'update', id, {
        providerId: 'selected-provider', modelAgentDeviceId: peerId,
      });
      assert.equal(edited.ok, true, JSON.stringify(edited));
      assert.equal((await get()).modelAgentDeviceId, peerId);
      assert.equal((await get()).providerId, 'selected-provider');
      scheduleAgentDevice.online = false;
      const denied = await scheduleCall(clients[2], 'update', id, {
        providerId: 'fixture-provider', modelAgentDeviceId: peerId,
      });
      assert.equal(denied.ok, false);
      assert.match(denied.error.message, /offline/i);
      assert.equal((await get()).providerId, 'selected-provider');
      assert.equal((await scheduleCall(clients[2], 'update', id, { name: 'Still editable offline' })).ok, true);
      const oldEdit = await scheduleCall(clients[2], 'update', id, { providerId: 'fixture-provider', model: 'fixture-model' });
      assert.equal(oldEdit.ok, false, 'a controller that omits an explicitly chosen location cannot change the route');
      assert.equal((await get()).modelAgentDeviceId, peerId);
      const local = await scheduleCall(clients[2], 'update', id, { providerId: 'fixture-provider', modelAgentDeviceId: '' });
      assert.equal(local.ok, true, JSON.stringify(local));
      assert.equal((await get()).modelAgentDeviceId, '');
      assert.equal((await scheduleCall(clients[2], 'delete', id)).ok, true);
      const poll = host.invokeRemoteAgent(peerId, REMOTE_AGENT_CHANNEL, [{ op: 'poll', runs: [], waitMs: 0 }]);
      const deniedPoll = assert.rejects(poll, { code: 'PRECONDITION_FAILED' });
      await pollEntered.promise;
      held = projectHold;
      pollReply.resolve({ items: [] });
      await deniedPoll;
    } finally {
      held = null;
      pollReply.resolve({ items: [] });
      scheduleAgentDevice = undefined;
      off();
      executor.stop();
    }
  });
  await t.test('Desktop Agent gets a definite refusal for explicit desktop notifications', async () => {
    const name = 'Unsupported desktop notification';
    const refused = await createFromDesktopAgent({ name, notify: { desktop: true, feishu: false } });
    assert.deepEqual(refused, {
      ok: false, code: 'INVALID_PARAMS', message: notificationRefusal,
    });
    const listed = await scheduleCall(clients[2], 'list');
    assert.equal(listed.result.some(row => row.name === name), false);
  });
  // Regression from the cloud acceptance: script-only remote writes did not
  // get the empty prompt already supplied by the local Agent path.
  const { prompt: _prompt, ...scriptDraft } = toolDraft;
  // The Desktop Agent already sends an empty string. A controller can omit the
  // field on the wire and must still get a committed script definition (SQLite).
  await t.test('Device Link can save a cloud script when the wire omits prompt', async () => {
    const name = 'Raw remote script with omitted prompt';
    const { result, ...receipt } = await scheduleCall(clients[0], 'create', {
      ...scriptDraft, name, executionMode: 'script',
      notify: { desktop: false, feishu: false },
      scriptConfig: { command: 'node --version', capabilities: [] },
    });
    assert.equal(receipt.ok, true, JSON.stringify(receipt));
    assert.deepEqual(sqlite.prepare('SELECT id, prompt FROM schedules WHERE name = ?').all(name),
      [{ id: result.id, prompt: '' }]);
    assert.equal((await scheduleCall(clients[0], 'delete', result.id)).ok, true);
  });
  for (const mode of ['omitted', 'empty']) {
    await t.test(`Desktop Agent can save a cloud script with an ${mode} prompt`, async () => {
      const name = `Remote script prompt ${mode}`;
      const readRows = sqlite.prepare('SELECT id, prompt FROM schedules WHERE name = ?');
      assert.deepEqual(readRows.all(name), []);
      const reply = await desktopSchedulerTools.call('schedule_create', {
        ...scriptDraft, name, device: 'host', executionMode: 'script',
        scriptConfig: { command: 'node --version', capabilities: [] },
        ...(mode === 'empty' ? { prompt: '' } : {}),
      });
      const receipt = JSON.parse(reply.content[0].text);
      assert.equal(receipt.ok, true, JSON.stringify(receipt));
      assert.deepEqual(readRows.all(name), [{ id: receipt.data.id, prompt: '' }]);
      assert.equal((await scheduleCall(clients[2], 'delete', receipt.data.id)).ok, true);
    });
  }
  // #14006 P2 (Device Link/SQLite integration): stored project mutations
  // must publish the same ID through the live push channel, even after deletion.
  await t.test('scopes saved project schedule changes to the owning buddy', async () => {
    // An explicit sessions subscription changes legacy push routing for that
    // controller, so use a separate link and leave the other clients' state intact.
    const controller = await connect('schedule-controller');
    t.after(() => controller.stop());
    assert.equal((await controller.invoke('host', {
      channel: 'device-link:subscribe', args: [{ topics: ['sessions'] }],
    })).ok, true);
    const changes = [];
    const unsubscribe = controller.onFrame(env => {
      if (env.kind === 'push' && env.src === 'host' && env.payload.channel === 'maker:schedule:event' &&
        env.payload.payload.type === 'changed') changes.push(env.payload.payload);
    });
    const workingDir = teammateWorkspaceDir(ownerScopedUserDataPath(), 'home-bot');
    const loader = scheduleRuntime.companionAutomationLoader();
    const scheduler = scheduleRuntime.mcp.getScheduler();
    const now = scheduler.clock.now;
    fs.mkdirSync(workingDir, { recursive: true });
    const config = {
      id: 'scoped-fixture', name: 'Buddy plan invalidation', prompt: 'fixture',
      cronExpr: '0 9 * * *', timezone: 'UTC', intervalMs: 120_000, expireAt: now() + 60_000,
    };
    try {
      await loader.upsertSchedule(workingDir, config);
      const { result: plans } = await scheduleCall(controller, 'list');
      const plan = plans.find(row => row.projectConfigId === config.id);
      assert.ok(plan);
      const observe = async (count, scoped = true) => {
        const forPlan = () => changes.filter(event => event.scheduleId === plan.id);
        await waitFor(() => forPlan().length >= count);
        assert.deepEqual(forPlan().at(-1), {
          type: 'changed', scheduleId: plan.id, ...(scoped ? { projectTeammateIds: ['home-bot'] } : {}),
        });
      };
      await observe(1);
      assert.equal((await scheduleCall(controller, 'pause', plan.id)).result.status, 'paused');
      await observe(2);
      assert.equal((await scheduleCall(controller, 'resume', plan.id)).result.status, 'active');
      await observe(3);
      scheduler.clock.now = () => config.expireAt;
      try { await scheduler.tick(); }
      finally { scheduler.clock.now = now; }
      await observe(4);
      assert.equal((await scheduleCall(controller, 'get', plan.id)).result.status, 'expired');
      sqlite.prepare("INSERT INTO schedule_runs(id,schedule_id,status) VALUES (?,?, 'success')")
        .run('old-project-run', plan.id);
      assert.equal((await scheduleCall(controller, 'delete-run', 'old-project-run')).ok, true);
      await observe(5, false);
      await loader.removeSchedule(workingDir, config.id);
      await observe(6);
      assert.equal((await scheduleCall(controller, 'get', plan.id)).result, null);
    } finally {
      unsubscribe();
      controller.stop();
    }
  });
  const modelChoice = { modelAgentKind: 'claude-code', modelAgentDeviceId: '',
    model: 'fixture-model', providerId: 'fixture-provider' };
  const selected = await desktopScheduler.invoke('host', 'update', [scheduleId, modelChoice]);
  assert.equal(selected.ok, true, JSON.stringify(selected));
  assert.equal(selected.data.model, modelChoice.model);
  assert.equal(selected.data.providerId, modelChoice.providerId);
  const rejected = await desktopScheduler.invoke('host', 'update', [scheduleId, { modelAgentDeviceId: 'other-device' }]);
  assert.equal(rejected.code, 'REMOTE_UNSUPPORTED');
  assert.equal((await scheduleCall(clients[2], 'get', scheduleId)).result.modelAgentDeviceId, '');
  const reset = await desktopScheduler.invoke('host', 'update', [scheduleId, {
    modelAgentKind: null, modelAgentDeviceId: null, model: null, providerId: null, effort: null,
  }]);
  assert.equal(reset.ok, true, JSON.stringify(reset));
  assert.equal(reset.data.model, undefined);
  assert.equal(reset.data.providerId, undefined);
  const scheduleListed = await scheduleCall(clients[0], 'list');
  assert.equal(scheduleListed.ok, true, JSON.stringify(scheduleListed));
  assert.equal(scheduleListed.result.find(row => row.id === scheduleId)?.name, 'Updated cloud device timer');
  assert.equal((await scheduleCall(clients[2], 'pause', scheduleId)).result?.status, 'paused');
  assert.deepEqual(await scheduleCall(clients[0], 'list-runs', scheduleId, 5), { ok: true, result: [] });
  assert.equal((await scheduleCall(clients[2], 'delete', scheduleId)).ok, true);
  assert.deepEqual(await scheduleCall(clients[0], 'get', scheduleId), { ok: true, result: null });

  // Integration regression: exercise the public Telegram projection and the
  // desktop's buddy management contract through a real Host relay connection.
  // Before the Host implements either entry, no controller can discover them.
  await t.test('personal Telegram status and offline have the same wire contract for phones and desktops', async () => {
    const reply = await clients[0].invoke('host', { channel: DL_TELEGRAM_STATUS_CHANNEL, args: [] });
    assert.deepEqual(reply, { ok: true, result: { kind: 'idle', appId: null, reason: null, code: null } });
    const start = await clients[0].invoke('host', { channel: DL_TELEGRAM_SET_ONLINE_CHANNEL,
      args: [{ online: true, expectedAppId: '123' }] });
    assert.equal(start.ok, false);
    assert.match(start.error.message, /^\[PERMISSION_DENIED\]/);
    telegramStatus = { kind: 'connected', appId: '123', botUsername: 'private-user-id' };
    const connected = { kind: 'connected', appId: '123', reason: null, code: null };
    assert.deepEqual(await clients[2].invoke('host', { channel: DL_TELEGRAM_STATUS_CHANNEL, args: [] }),
      { ok: true, result: connected });
    const offline = expectedAppId => clients[0].invoke('host', { channel: DL_TELEGRAM_SET_ONLINE_CHANNEL,
      args: [{ online: false, expectedAppId }] });
    assert.match((await offline('456')).error.message, /^\[PRECONDITION_FAILED\]/);
    assert.equal(telegramOfflineCalls, 0);
    assert.deepEqual(await offline('123'), { ok: true, result: { ...connected, kind: 'offline' } });
    assert.equal(telegramOfflineCalls, 1);
  });
  // Integration: Docked Desktop and Mobile peers both consume the Host's
  // existing status channel. Old hosts omit the new field; native bind material
  // must never appear even if an internal source has additional fields.
  await t.test('same-account peers get the official status projection without authorization material', async t => {
    t.after(() => { officialTelegram = undefined; });
    const official = { enabled: true, status: 'connected', bindingState: 'confirmed', available: true };
    officialTelegram = { ...official, link: 'synthetic-binding-link-canary',
      bindingId: 'synthetic-private-binding-id' };
    for (const controller of [clients[0], clients[2]]) {
      const result = await controller.invoke('host', { channel: DL_TELEGRAM_STATUS_CHANNEL, args: [] });
      assert.equal(result.ok, true);
      assert.deepEqual(result.result.official, official);
      assert.ok(!JSON.stringify(result).includes('synthetic-binding-link-canary'));
      const caps = await controller.invoke('host', { channel: REMOTE_RESOURCE_INVOKE_CHANNEL, args: [{
        client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: [], locale: 'zh-CN' },
        collectionId: 'teammates', actionId: BOT_SETTINGS_ACTION_ID,
        input: { v: BOT_SETTINGS_PROTOCOL_VERSION, op: 'caps' },
      }] });
      assert.equal(caps.ok, true);
      assert.deepEqual(caps.result.result.value.officialTelegram, {
        ...official, managementLabel: 'Cindy 官方 · 跟随本机启停',
      });
      assert.ok(!JSON.stringify(caps).includes('synthetic-private-binding-id'));
    }
  });
  await t.test('ordinary Host denies the CIS-only IM settings route', async () => {
    const reply = await clients[2].invoke('host', {
      channel: CLOUD_IM_SETTINGS_CHANNEL, args: [{ call: 'maker:hook-control:get', args: [] }],
    });
    assert.equal(reply.ok, false);
    assert.equal(reply.error.code, 'CHANNEL_NOT_ALLOWED');
  });
  // Production entry: the same Host registry serves the Pi manager to both a desktop and phone
  // controller. The client sends only a source and explicit version; paths and URLs stay local.
  await t.test('Host Pi kernel resource exposes status and explicit install through Device Link', async () => {
    const client = { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: ['status', 'form'], locale: 'en' };
    const manifest = await clients[2].invoke('host', { channel: REMOTE_RESOURCE_MANIFEST_CHANNEL, args: [{ client }] });
    assert.equal(manifest.ok, true, JSON.stringify(manifest));
    assert.ok(manifest.result.collections.some(collection => collection.id === 'pi-kernel'));
    const listed = await clients[0].invoke('host', { channel: REMOTE_RESOURCE_LIST_CHANNEL,
      args: [{ client, collectionId: 'pi-kernel' }] });
    assert.equal(listed.ok, true, JSON.stringify(listed));
    assert.deepEqual(listed.result.items[0].ref, { collectionId: 'pi-kernel', kind: 'pi-kernel', id: 'host' });
    assert.deepEqual(listed.result.items[0].actions.map(action => action.id), ['check', 'install']);
    const detail = await clients[2].invoke('host', { channel: REMOTE_RESOURCE_GET_CHANNEL,
      args: [{ client, ref: { collectionId: 'pi-kernel', kind: 'pi-kernel', id: 'host' } }] });
    assert.equal(detail.ok, true, JSON.stringify(detail));
    assert.equal(detail.result.blocks.find(block => block.id === 'state')?.data?.state?.currentVersion, '1.2.3');
    const installed = await clients[0].invoke('host', { channel: REMOTE_RESOURCE_INVOKE_CHANNEL, args: [{
      client, collectionId: 'pi-kernel', resourceRef: { collectionId: 'pi-kernel', kind: 'pi-kernel', id: 'host' },
      actionId: 'install', input: { source: 'official', version: '1.2.3' },
    }] });
    assert.equal(installed.ok, true, JSON.stringify(installed));
    assert.deepEqual(piKernelCalls, [{ source: 'official', version: '1.2.3' }]);
  });
  /*
   * Production entry: a same-account phone and desktop read the Host's group resource through
   * the real relay, and management is admitted only before the profile is held. The existing
   * Desktop provider tests never mount createHostDeviceLink. Minimal failure: omit groupEntry
   * from this fixture; manifest and list then report the old Host's unsupported collection.
   * Tier: integration, using this file's isolated SQLite and loopback relay.
   */
  await t.test('Host group resource serves a bounded list and timeline and guards management', async () => {
    const client = { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION,
      primitives: [BOT_GROUP_CHAT_PRIMITIVE, BOT_GROUP_READ_ONLY_PRIMITIVE], locale: 'en' };
    const ref = { collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, kind: 'bot-group', id: groupId };
    const manifest = await clients[2].invoke('host', { channel: REMOTE_RESOURCE_MANIFEST_CHANNEL, args: [{ client }] });
    assert.equal(manifest.ok, true, JSON.stringify(manifest));
    assert.ok(manifest.result.collections.some(collection => collection.id === BOT_GROUP_REMOTE_COLLECTION_ID));
    const list = () => clients[0].invoke('host', { channel: REMOTE_RESOURCE_LIST_CHANNEL,
      args: [{ client, collectionId: BOT_GROUP_REMOTE_COLLECTION_ID }] });
    const [first, second] = await Promise.all([list(), list()]);
    for (const reply of [first, second]) {
      assert.equal(reply.ok, true, JSON.stringify(reply));
      assert.deepEqual(reply.result.items.map(item => item.ref.id), [groupId]);
    }
    assert.equal(groupReads.filter(route => route === '/conversations?limit=100').length, 1,
      'concurrent list refreshes share a single Chat Server read');
    assert.equal((await list()).ok, true);
    assert.equal(groupReads.filter(route => route === '/conversations?limit=100').length, 1,
      'successive controller refreshes within the bounded cache lifetime reuse the list');
    assert.equal(groupReads.filter(route => route === `/conversations/${groupId}/messages?limit=100`).length, 0,
      'sidebar summaries use the snapshot and do not read every message page');
    const detail = await clients[2].invoke('host', { channel: REMOTE_RESOURCE_GET_CHANNEL, args: [{ client, ref }] });
    assert.equal(detail.ok, true, JSON.stringify(detail));
    const chat = detail.result.blocks.find(block => block.primitive === BOT_GROUP_READ_ONLY_PRIMITIVE);
    assert.equal(chat?.data?.messages[0]?.content, 'Fixture timeline row');
    assert.equal(chat?.data?.messages.length, 1, 'another member’s private computer notice stays out of the timeline');
    assert.equal(JSON.stringify(first.result.items[0]).includes('Private computer availability'), false,
      'another member’s private computer notice stays out of the list preview');
    assert.equal(chat?.data?.supportsGroupExecution, false);
    assert.equal(chat?.data?.round.canStop, false);
    const newController = { ...client, primitives: [...client.primitives, BOT_GROUP_EXECUTION_PRIMITIVE] };
    const stillReadOnly = await clients[2].invoke('host', { channel: REMOTE_RESOURCE_GET_CHANNEL, args: [{ client: newController, ref }] });
    assert.equal(stillReadOnly.ok, true, JSON.stringify(stillReadOnly));
    assert.equal(stillReadOnly.result.blocks[0].primitive, BOT_GROUP_READ_ONLY_PRIMITIVE);
    assert.equal(hasGroupViewer(groupId), false, 'a legacy link is not a focused group viewer');
    const update = input => clients[2].invoke('host', { channel: REMOTE_RESOURCE_INVOKE_CHANNEL,
      args: [{ client, collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, actionId: 'update', resourceRef: ref, input }] });
    const changed = await update({ name: 'Renamed fixture', expectedRevision: 1 });
    assert.equal(changed.ok, true, JSON.stringify(changed));
    assert.deepEqual(groupWrites.at(-1), { route: `/conversations/${groupId}`, method: 'PATCH', actorId: humanId,
      body: { operationId: groupWrites.at(-1).body.operationId, expectedRevision: 1, name: 'Renamed fixture' } });
    const snapshotsBeforeTargetedRefresh = groupReads.filter(route => route === `/conversations/${groupId}/snapshot`).length;
    assert.equal((await list()).ok, true);
    assert.equal(groupReads.filter(route => route === '/conversations?limit=100').length, 1,
      'a targeted group change reuses the room roster instead of re-reading all rooms');
    assert.equal(groupReads.filter(route => route === `/conversations/${groupId}/snapshot`).length,
      snapshotsBeforeTargetedRefresh + 1, 'a targeted change refreshes only its group summary');
    const read = await clients[0].invoke('host', { channel: REMOTE_RESOURCE_INVOKE_CHANNEL,
      args: [{ client, collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, actionId: 'read', resourceRef: ref,
        input: { messageId } }] });
    assert.equal(read.ok, true, JSON.stringify(read));
    assert.equal(groupWrites.at(-1).route, `/conversations/${groupId}/read`);
    const action = (actionId, input, resource = ref) => clients[2].invoke('host', {
      channel: REMOTE_RESOURCE_INVOKE_CHANNEL,
      args: [{ client, collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, actionId,
        ...(resource ? { resourceRef: resource } : {}), input }],
    });
    assert.equal((await action('create', { name: 'Another group', botIds: ['home-bot', 'away-bot'] }, null)).ok, true);
    assert.equal(groupWrites.at(-1).route, '/conversations');
    assert.deepEqual(groupWrites.at(-1).body.participants, botIds);
    assert.equal((await action('remove-member', { actorId: botIds[0] })).ok, true);
    assert.deepEqual({ route: groupWrites.at(-1).route, actorId: groupWrites.at(-1).actorId,
      action: groupWrites.at(-1).body.action }, { route: `/conversations/${groupId}/members`, actorId: botIds[0], action: 'leave' },
    'an owned companion leaves on its own authority, as on Desktop');
    assert.equal((await action('set-members', { botIds: ['home-bot'] })).ok, true);
    assert.deepEqual(groupWrites.at(-1).body, { operationId: groupWrites.at(-1).body.operationId,
      actorId: botIds[1], action: 'remove' });
    assert.equal((await action('notifications', { mode: 'mentions' })).ok, true);
    assert.equal(groupWrites.at(-1).route, `/conversations/${groupId}/read`);
    assert.equal((await action('delete', { expectedRevision: 1 })).ok, true);
    assert.equal(groupWrites.at(-1).body.archived, true);
    assert.equal((await action('leave', {})).ok, true);
    assert.equal(groupWrites.at(-1).body.action, 'leave');
    held = projectHold;
    try {
      const before = groupWrites.length;
      const denied = await update({ name: 'Must not write', expectedRevision: 1 });
      assert.equal(denied.ok, false);
      assert.equal(groupWrites.length, before);
    } finally { held = null; }
    let reached;
    let releaseSnapshot;
    const atSnapshot = new Promise(resolve => { reached = resolve; });
    beforeGroupSnapshot = () => { reached(); return new Promise(resolve => { releaseSnapshot = resolve; }); };
    const before = groupWrites.length;
    const inFlight = update({ name: 'Old hold generation', expectedRevision: 1 });
    await atSnapshot;
    companionProfileHoldGeneration++;
    releaseSnapshot();
    const stale = await inFlight;
    beforeGroupSnapshot = async () => {};
    assert.equal(stale.ok, false);
    assert.equal(groupWrites.length, before, 'a late preflight cannot write under a new profile generation');
    let snapshots = 0;
    let innerSnapshotReached;
    let releaseInnerSnapshot;
    const waitingForInnerSnapshot = new Promise(resolve => { innerSnapshotReached = resolve; });
    beforeGroupSnapshot = () => ++snapshots === 2
      ? (innerSnapshotReached(), new Promise(resolve => { releaseInnerSnapshot = resolve; })) : Promise.resolve();
    const beforeInner = groupWrites.length;
    const inInnerManagement = update({ name: 'Stale inner management', expectedRevision: 1 });
    await waitingForInnerSnapshot;
    companionProfileHoldGeneration++;
    releaseInnerSnapshot();
    const innerStale = await inInnerManagement;
    beforeGroupSnapshot = async () => {};
    assert.equal(innerStale.ok, false);
    assert.equal(groupWrites.length, beforeInner,
      'a scope change inside group management is rejected before its Chat Server write');
    const send = await clients[0].invoke('host', { channel: REMOTE_RESOURCE_INVOKE_CHANNEL,
      args: [{ client, collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, actionId: 'send', resourceRef: ref,
        input: { text: 'Must not run', clientId: randomUUID() } }] });
    assert.equal(send.ok, false, 'G1 never advertises group execution before G2');
    for (const actionId of ['hide', 'set-assistant']) {
      const result = await action(actionId, {});
      assert.equal(result.ok, false);
      assert.match(result.error.message, /^\[UNSUPPORTED_CAPABILITY\]/);
    }

    // A same-account link can still be open when the Host loses its login authority.
    // Both collections must return the stable resource error, including after an admitted read.
    let snapshotStarted, unblockSnapshot;
    const reading = new Promise(resolve => { snapshotStarted = resolve; });
    beforeGroupSnapshot = () => { snapshotStarted(); return new Promise(resolve => { unblockSnapshot = resolve; }); };
    const staleGroup = clients[2].invoke('host', { channel: REMOTE_RESOURCE_GET_CHANNEL, args: [{ client, ref }] });
    await reading;
    canRegister = false;
    try {
      unblockSnapshot();
      const deniedReplies = await Promise.all([staleGroup, clients[2].invoke('host', {
        channel: REMOTE_RESOURCE_LIST_CHANNEL, args: [{ client, collectionId: 'teammates' }],
      })]);
      for (const denied of deniedReplies) {
        assert.equal(denied.ok, false);
        assert.match(denied.error.message, /^\[PERMISSION_DENIED\]/);
      }
    } finally { canRegister = true; beforeGroupSnapshot = async () => {}; }
    const oldClient = { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: [BOT_GROUP_CHAT_PRIMITIVE] };
    const oldManifest = await clients[0].invoke('host', { channel: REMOTE_RESOURCE_MANIFEST_CHANNEL, args: [{ client: oldClient }] });
    assert.equal(oldManifest.result.collections.some(item => item.id === BOT_GROUP_REMOTE_COLLECTION_ID), false,
      'an old phone must not discover a group whose composer it cannot suppress');
    const oldList = await clients[0].invoke('host', { channel: REMOTE_RESOURCE_LIST_CHANNEL,
      args: [{ client: oldClient, collectionId: BOT_GROUP_REMOTE_COLLECTION_ID }] });
    assert.deepEqual(oldList.result.items, []);
    const oldDetail = await clients[0].invoke('host', { channel: REMOTE_RESOURCE_GET_CHANNEL, args: [{ client: oldClient, ref }] });
    assert.equal(oldDetail.ok, false);
  });
  await t.test('personal Telegram and Lark expose the desktop IM discovery operation without remote credential writes', async () => {
    const client = { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: [] };
    const manifest = await clients[2].invoke('host', { channel: REMOTE_RESOURCE_MANIFEST_CHANNEL, args: [{ client }] });
    assert.equal(manifest.ok, true, JSON.stringify(manifest));
    const teammates = manifest.result.collections.find(collection => collection.id === 'teammates');
    assert.ok(teammates?.actions?.some(action => action.id === BOT_SETTINGS_ACTION_ID));
    const ask = op => clients[0].invoke('host', { channel: REMOTE_RESOURCE_INVOKE_CHANNEL, args: [{
      client, collectionId: 'teammates', actionId: BOT_SETTINGS_ACTION_ID,
      input: { v: BOT_SETTINGS_PROTOCOL_VERSION, op },
    }] });
    const caps = await ask('caps');
    assert.equal(caps.ok, true, JSON.stringify(caps));
    assert.deepEqual(caps.result.result.value.ops, ['caps', 'channels.im.listAdoptable',
      discordStatusOp, discordListOp, discordEditOp]);
    assert.equal(Object.hasOwn(caps.result.result.value, 'officialTelegram'), false);
    assert.deepEqual((await ask('channels.im.listAdoptable')).result.result, {
      ok: true, value: { bots: [
        { channel: 'telegram', identity: '@fixture_bot' },
        { channel: 'feishu', identity: 'fixture_lark_app', service: 'lark' },
      ] },
    });
    assert.equal((await ask('channels.im.add')).result.result.code, 'INVALID_PARAMS');
  });
  // Integration. Personal Discord settings use the production owner-authorized
  // relay, independently of the buddy connection settings. The CLI loopback
  // in telegram.test.mjs exercises the real Discord runtime and persisted ACL.
  await t.test('both same-account controllers use personal Discord settings for the current connection', async () => {
    const ask = async (controller, op, args) => {
      const reply = await controller.invoke('host', discordSettings(op, args));
      assert.equal(reply.ok, true, JSON.stringify(reply));
      return reply.result.result;
    };
    const connection = { connectionId: discordConnection };
    for (const controller of [clients[0], clients[2]]) {
      assert.deepEqual(await ask(controller, discordStatusOp), { ok: true, value: discordStatus });
      assert.deepEqual(await ask(controller, discordListOp, connection), { ok: true, value: discordChannels });
      assert.equal((await ask(controller, 'channels.im.listDiscordChannels', { id: discordConnection })).code, 'INVALID_PARAMS');
    }
    const access = { channels: [{ guildId: '666666666666666666', channelId: '777777777777777777' }] };
    const obsolete = { connectionId: 'obsolete', access };
    assert.equal((await ask(clients[0], discordListOp, obsolete)).code, 'PRECONDITION_FAILED');
    assert.equal((await ask(clients[0], discordEditOp, obsolete)).code, 'PRECONDITION_FAILED');
    held = projectHold;
    try {
      const refused = await clients[0].invoke('host', discordSettings(discordEditOp, { ...connection, access }));
      assert.equal(refused.ok && refused.result.result.ok, false);
      assert.equal(discordWrites, 0);
    } finally {
      held = null;
    }
    assert.deepEqual(await ask(clients[0], discordEditOp, { ...connection, access }),
      { ok: true, value: { ...discordChannels, access } });
    assert.deepEqual(await ask(clients[2], discordListOp, connection), { ok: true, value: { ...discordChannels, access } });
    assert.equal(discordWrites, 1);
  });
  /*
   * Test value (engineering-conventions §3.2): the real Host Device Link entry must expose a
   * companion only when Chat Server's owner-scoped actor names this Host as home. The existing
   * Desktop roster tests never enter the Node Host. Minimal failure: one local profile whose
   * actor is homed here, beside an identical profile homed elsewhere. Tier: integration; this
   * file already owns the real loopback relay and isolated SQLite fixture.
   */
  await t.test('advertises the owner-bound teammate collection through the Host relay', async t => {
    t.after(() => { chatDeviceId = 'host'; companionDeviceId = 'host'; companionHome = true;
      homeBotDeviceId = 'host'; onChatActors = () => {}; held = null; });
    for (const id of ['home', 'away', 'unclaimed', 'disabled']) {
      sqlite.prepare(`INSERT INTO sessions(id,title,source,status,working_dir,workspace_kind,created_at,updated_at)
        VALUES (?, 'Conversation', 'bot', 'active', '/project', 'project', 1, 1)`).run(`${id}-session`);
      sqlite.prepare(`INSERT INTO bot_session_links(id,bot_id,session_id,role,created_at)
        VALUES (?, ?, ?, 'canonical', 1)`).run(`${id}-link`, `${id}-bot`, `${id}-session`);
      t.after(() => {
        sqlite.prepare('DELETE FROM bot_session_links WHERE id=?').run(`${id}-link`);
        sqlite.prepare('DELETE FROM sessions WHERE id=?').run(`${id}-session`);
      });
    }
    const client = { protocolVersion: 1, primitives: [], locale: 'en' };
    const list = (i = 2) => clients[i].invoke('host', { channel: REMOTE_RESOURCE_LIST_CHANNEL,
      args: [{ client, collectionId: 'teammates' }] });
    const get = () => clients[1].invoke('host', { channel: REMOTE_RESOURCE_GET_CHANNEL,
      args: [{ client, ref: { collectionId: 'teammates', kind: 'bot', id: 'home-bot' } }] });
    const manifest = await clients[2].invoke('host', { channel: REMOTE_RESOURCE_MANIFEST_CHANNEL, args: [{ client }] });
    assert.equal(manifest.ok, true, JSON.stringify(manifest));
    assert.ok(manifest.result.collections.some(collection => collection.id === 'teammates'));
    assert.deepEqual(chatRoutes, [], 'manifest does not need a Chat Server read');
    const sidebar = await clients[2].invoke('host', { channel: 'local-db:sessions:get-many',
      args: [{ projection: 'sidebar-status', ids: ['home-session', 'away-session', 'task'] }] });
    assert.deepEqual(sidebar, { ok: true, result: { sessions: [{ id: 'task', status: 'idle' }] } });
    assert.deepEqual(chatRoutes, [], 'sidebar status does not need a Chat Server read');
    // Delay the actor response so simultaneous requests from two controllers share one refresh.
    onChatActors = () => new Promise(resolve => setTimeout(resolve, 20));
    const [roster, concurrentDetail] = await Promise.all([list(), get()]);
    onChatActors = () => {};
    assert.equal(roster.ok, true, JSON.stringify(roster));
    assert.deepEqual(roster.result.items.map(item => item.ref.id), ['home-bot']);
    assert.equal(concurrentDetail.ok, true, JSON.stringify(concurrentDetail));
    const detail = await get();
    assert.equal(detail.ok, true, JSON.stringify(detail));
    assert.equal(detail.result.display.title, 'Home buddy');
    assert.deepEqual(detail.result.links, [{ rel: 'conversation', target: { kind: 'session', sessionId: 'home-session' } }]);
    assert.equal(detail.result.display.lastReadAt, undefined, 'Host does not claim the Desktop read-receipt action');
    assert.equal(roster.result.items[0].display.teammateActivity, undefined, 'the identity projection does not report live activity');
    assert.deepEqual(chatRoutes, ['/me', '/actors'], 'concurrent callers and a later get share one identity snapshot');
    const { assertCurrent, isFresh, ...home } = await companionEntry.verifyLocalHome('home-bot');
    assert.doesNotThrow(assertCurrent);
    assert.equal(isFresh(), true);
    assert.deepEqual(home, {
      actorId: 'actor-home', humanActorId: 'human', deviceId: 'host',
    }, 'write admission verifies the server home and account');
    assert.equal(await companionEntry.verifyLocalHome('away-bot'), null, 'a remote copy is never this Host’s writer');
    homeBotDeviceId = 'laptop';
    homeClock += 59_999;
    assert.equal((await list()).result.items.length, 1, 'reuse the snapshot before its deadline');
    assert.equal(await companionEntry.verifyLocalHome('home-bot'), null,
      'writes do not trust the roster’s still-fresh read cache after a home move');
    homeClock++;
    const moved = await list();
    assert.deepEqual(moved.result.items, [], 'the next read after expiry observes the new home');
    companionDeviceId = 'different-device';
    const wrongIdentity = await list();
    assert.equal(wrongIdentity.ok, false, 'a mismatched signed-in device cannot claim a home');
    assert.equal(chatRoutes.at(-1), '/me', 'identity mismatch does not read actor details');
    const beforeRetry = chatRoutes.length;
    chatDeviceId = homeBotDeviceId = 'different-device';
    companionHome = false;
    assert.deepEqual((await list()).result.items, [], 'no companion-home capability means no roster even with matching actors');
    assert.deepEqual(chatRoutes.slice(beforeRetry), ['/me'], 'a failed identity read is not cached');
    chatDeviceId = companionDeviceId = homeBotDeviceId = 'host';
    companionHome = true;
    assert.equal((await list()).result.items.length, 1);
    homeBotDeviceId = 'laptop';
    beginAppSessionBoundary()();
    assert.deepEqual((await list()).result.items, [], 'the owner boundary clears a fresh snapshot immediately');
    homeBotDeviceId = 'host';
    setCurrentDbClient(db, 'test-headless-owner');
    assert.equal((await list()).result.items.length, 1, 'a replacement DB lease does not reuse the expired owner projection');
    homeBotDeviceId = 'laptop';
    held = projectHold;
    companionProfileHoldGeneration++;
    assert.deepEqual((await list()).result.items, [], 'profile hold invalidates the pre-hold snapshot');
    held = null;
    homeBotDeviceId = 'host';
    onChatActors = () => { beginAppSessionBoundary()(); };
    const retired = await list();
    assert.equal(retired.ok, false, 'a boundary that completes during actor read cannot publish the retired result');
    onChatActors = () => {};
    assert.equal((await list()).result.items.length, 1, 'the next read uses a fresh snapshot');
  });
  // Task tags have a dedicated dispatch port, separate from the ordinary IPC registry.
  const tags = await clients[2].invoke('host', { channel: 'local-db:task-tags:execute', args: [{ action: 'list' }] });
  assert.deepEqual(tags, { ok: true, result: { tags: [], sessions: [] } });
  /*
   * Test value (engineering-conventions §3.2): the production Device Link dispatcher must
   * send Pi child control and the task-card exact stop to this Host's runtime. Existing
   * subagent read tests do not exercise either write. The mobile-shaped same-account
   * request is only a wire fixture; the Mobile production adapter is checked below. Tier:
   * integration, reusing this file's real relay, profile and controller fixture.
   */
  await t.test('routes remote Pi subagent control and exact stop to the owning Host', async () => {
    const command = { sessionId: 'task', taskId: 'child-run', action: 'steer', message: 'continue here' };
    const controlled = await clients[0].invoke('host', {
      channel: 'maker:pi-subagent:control', args: [command],
    });
    assert.deepEqual(controlled, { ok: true, result: { ok: true, controlled: 1 } });
    assert.deepEqual(piSubagentControls.map(({ runId, action, message }) => ({ runId, action, message })),
      [{ runId: 'child-run', action: 'steer', message: 'continue here' }]);
    const stopped = await clients[0].invoke('host', {
      channel: 'maker:agent-task:stop', args: ['task', 'child-run'],
    });
    assert.deepEqual(stopped, { ok: true, result: { ok: true } });
    assert.deepEqual(piLiveStops, []);
    assert.deepEqual(piSubagentControls.map(({ runId, action }) => ({ runId, action })),
      [{ runId: 'child-run', action: 'steer' }, { runId: 'child-run', action: 'stop' }]);
    // When no detached run remains, the same Device Link channel reaches the
    // Host's live exact-stop wrapper rather than reporting a false success.
    hidePiRunAfterDiscovery = true;
    try {
      const liveStopped = await clients[0].invoke('host', {
        channel: 'maker:agent-task:stop', args: ['task', 'child-run'],
      });
      assert.deepEqual(liveStopped, { ok: true, result: { ok: true } });
      assert.deepEqual(piLiveStops, ['child-run']);
    } finally { hidePiRunAfterDiscovery = false; }
    const followed = await clients[0].invoke('host', { channel: 'maker:pi-subagent:control',
      args: [{ sessionId: 'task', taskId: 'child-run', childId: 'child-1', action: 'follow_up', message: 'one more' }] });
    assert.deepEqual(followed, { ok: true, result: { ok: true, controlled: 1 } });
    assert.equal(piSubagentControls.at(-1).childId, 'child-1');
    piRun.state = 'completed';
    try {
      const resumed = await clients[0].invoke('host', { channel: 'maker:pi-subagent:control',
        args: [{ sessionId: 'task', taskId: 'child-run', childId: 'child-1', action: 'resume', message: 'resume here' }] });
      assert.deepEqual(resumed, { ok: true, result: { ok: true, controlled: 1 } });
      assert.deepEqual(piResumes, [['child-run', 'resume here', 'child-1']]);
      // The real Device Link entry must carry its captured hold generation
      // through the shared control into the async Pi resume path. A Desktop
      // takeover after dispatch must return a refusal, not a success receipt.
      holdDuringPiResume = true;
      try {
        const takeover = await clients[0].invoke('host', { channel: 'maker:pi-subagent:control',
          args: [{ sessionId: 'task', taskId: 'child-run', action: 'resume', message: 'too late' }] });
        assert.equal(takeover.ok, false);
        assert.match(JSON.stringify(takeover.error), /PRECONDITION_FAILED.*HOST_PROFILE_IN_USE_BY_DESKTOP/);
        assert.deepEqual(piResumes, [['child-run', 'resume here', 'child-1']]);
      } finally {
        holdDuringPiResume = false;
        held = null;
      }
    } finally { piRun.state = 'running'; }
    const heldBeforeControl = piSubagentControls.length;
    held = projectHold;
    try {
      const refused = await clients[0].invoke('host', { channel: 'maker:pi-subagent:control', args: [command] });
      assert.equal(refused.ok, false);
      assert.equal(piSubagentControls.length, heldBeforeControl);
    } finally { held = null; }
  });
  /*
   * Test value (engineering-conventions §3.2): the Mobile production adapter used by
   * the Pi control sheet must route each action through a real loopback Device Link
   * to Host's production piSubagentControlCore. The previous fixture hand-built the
   * wire envelope, so a broken Mobile adapter stayed green. Minimal failure: a Pi
   * child on the remote owner; an old peer returns CHANNEL_NOT_ALLOWED while a new
   * peer can refuse an ineligible run with UNSUPPORTED_CAPABILITY. Tier: integration.
   */
  await t.test('mobile Pi control adapter routes four actions and separates old channel from capability refusal', async t => {
    const target = { provider: 'pi', deviceId: 'host', sessionId: 'task', runIdOrAlias: 'child-run' };
    const detail = { provider: 'pi', parentToolUseId: 'child-run', logicalAgentId: 'child-run' };
    const mobileInvoke = async (deviceId, channel, args, options) => {
      options?.preSend?.();
      const reply = await clients[0].invoke(deviceId, { channel, args });
      options?.preSend?.();
      if (!reply.ok && reply.error.code === 'IPC_ERROR') throw new Error(reply.error.message);
      if (!reply.ok) throw new DeviceLinkError(reply.error.code, reply.error.message);
      return reply.result;
    };
    const before = piSubagentControls.length;
    const resumedBefore = piResumes.length;
    for (const action of ['steer', 'follow_up', 'stop']) {
      assert.equal(await controlPiSubagent(mobileInvoke, target, detail, action,
        action === 'stop' ? undefined : `${action} from mobile`, 'child-1', () => {}), true);
    }
    assert.deepEqual(piSubagentControls.slice(before).map(({ action, childId }) => [action, childId]),
      [['steer', 'child-1'], ['follow_up', 'child-1'], ['stop', 'child-1']]);
    piRun.state = 'completed';
    try {
      assert.equal(await controlPiSubagent(mobileInvoke, target, detail, 'resume',
        'resume from mobile', 'child-1', () => {}), true);
      assert.deepEqual(piResumes.slice(resumedBefore), [['child-run', 'resume from mobile', 'child-1']]);
      await assert.rejects(controlPiSubagent(mobileInvoke, target, detail, 'steer',
        'too late', 'child-1', () => {}), error =>
        error.message.includes('UNSUPPORTED_CAPABILITY') && !isRemoteSubagentControlUpdateRequired(error));
    } finally { piRun.state = 'running'; }

    const old = new DeviceLinkClient({
      getWsUrl: () => url, getToken: async () => 'synthetic-legacy-host',
      getHello: () => ({ deviceName: 'legacy-host', platform: 'linux', appVersion: 'old', remoteControlEnabled: true }),
      createWebSocket: (address, headers) => new WebSocket(address, { headers }),
    });
    t.after(() => old.stop());
    const oldChannels = [];
    old.onFrame(frame => {
      if (frame.kind === 'link-open') old.sendLinkAccept(frame.src, frame.id, { appVersion: 'old', allowlistHash: '' });
      if (frame.kind !== 'invoke') return;
      oldChannels.push(frame.payload.channel);
      old.sendInvokeResult(frame.src, frame.id, { ok: false,
        error: { code: 'CHANNEL_NOT_ALLOWED', message: `channel '${frame.payload.channel}' not allowed remotely` } });
    });
    old.start();
    await waitFor(() => old.getStatus() === 'online');
    await clients[0].openLink('legacy-host', { controllerName: 'ios', protocolVersion: PROTOCOL_VERSION, appVersion: 'test' });
    await assert.rejects(controlPiSubagent(mobileInvoke, { ...target, deviceId: 'legacy-host' }, detail,
      'steer', 'old host', 'child-1', () => {}), error =>
      error.code === 'CHANNEL_NOT_ALLOWED' && isRemoteSubagentControlUpdateRequired(error));
    assert.deepEqual(oldChannels, ['maker:pi-subagent:control']);
  });
  /*
   * Production Host assembly: the same owner/generation capture that main.ts supplies
   * protects both the detached mailbox and the exact-stop live-session fallback.
   * Switching either boundary after the awaited run lookup was previously untested;
   * mutation of the capture or exact-stop wrapper must permit a write here.
   * Tier: integration, using the real loopback Device Link and Host assembly.
   */
  await t.test('refuses Pi control and exact stop after an owner or hold generation change', async () => {
    const command = { sessionId: 'task', taskId: 'child-run', action: 'steer', message: 'must not write' };
    for (const boundary of ['account', 'profile']) {
      const beforeMailbox = piSubagentControls.length;
      const beforeLive = piLiveStops.length;
      changePiOwnerAfterDiscovery = boundary === 'account';
      changePiGenerationAfterDiscovery = boundary === 'profile';
      try {
        const control = await clients[0].invoke('host', { channel: 'maker:pi-subagent:control', args: [command] });
        assert.equal(control.ok, false, JSON.stringify(control));
        assert.equal(piSubagentControls.length, beforeMailbox);
        // The exact-stop wrapper is captured during Host assembly before the
        // detached lookup's await. Change the boundary after that capture and
        // assert the live session never sees the stop.
        changePiOwnerAfterDiscovery = false;
        changePiGenerationAfterDiscovery = false;
        const liveStop = piSubagentControl.getLiveSession('task');
        assert.ok(liveStop);
        if (boundary === 'account') piOwner = { id: 'another-account' };
        else piHoldGeneration++;
        assert.throws(() => liveStop.stopBackgroundTask('child-run'), /Host (account|profile ownership) changed/);
        assert.equal(piLiveStops.length, beforeLive);
      } finally {
        changePiOwnerAfterDiscovery = false;
        changePiGenerationAfterDiscovery = false;
        piOwner = { id: 'first-account' };
        piHoldGeneration = 0;
      }
    }
  });
  /*
   * Test value (engineering-conventions §3.2)
   * - Production entry and observable result: createHostDeviceLink over the real loopback relay;
   *   a mobile controller can create a project directory, list its parent, stat it, read and update
   *   draft/worktree defaults, invoke maker:send, change task settings and read Git safety state.
   * - Bug/rule basis: the Host returned NOT_FOUND for fs:list-dir and maker:get-new-maker-defaults
   *   despite the existing allowlist and desktop implementation; architecture-invariants §5 requires
   *   both launchers to be wired, including the draft step that follows adding a project.
   * - Existing coverage gap: this integration covered tasks and model controls, not the mobile
   *   project/draft workflow, direct send, session settings or the hold behavior of those writes.
   *   Real Git lifecycle behavior is covered by scripts/worktree-lifecycle.git-integration.mjs.
   * - Minimal failing input: mkdir-p followed by list-dir on the parent and maker:get-new-maker-defaults;
   *   an unpatched Host fails before any filesystem work or returns NOT_FOUND for the draft defaults.
   *   maker:send, draft/worktree writes and session settings use the same registry, and writes must
   *   also be rejected during a desktop profile hold.
   * - Tier: integration (real relay + temporary profile/filesystem); the whole file takes about
   *   10 seconds because it also reuses the existing multi-client/database/connection fixtures.
   */
  const createdDir = path.join(profile, 'mobile-created-project');
  const made = await clients[0].invoke('host', { channel: 'fs:mkdir-p', args: [{ path: createdDir }] });
  assert.equal(made.ok, true, JSON.stringify(made));
  assert.equal(made.result.resolvedPath, createdDir);
  const listing = await clients[0].invoke('host', { channel: 'fs:list-dir', args: [{ path: profile }] });
  assert.equal(listing.ok, true, JSON.stringify(listing));
  assert.equal(listing.result.resolvedPath, profile);
  assert.ok(listing.result.entries.some(entry => entry.name === 'mobile-created-project' && entry.kind === 'dir'));
  const stat = await clients[0].invoke('host', { channel: 'fs:stat-path', args: [{ path: createdDir }] });
  assert.deepEqual(stat.result, { kind: 'dir', resolvedPath: createdDir });
  const refused = await clients[2].invoke('host', { channel: 'maker:set-model', args: ['task', 'release-refusal'] });
  assert.deepEqual(refused, { ok: false, error: { code: 'IPC_ERROR', message: '[PRECONDITION_FAILED] ' + releaseFailure().message } });
  // Regression (Greptile P1 on #12125): on the Host nothing else waits for the background checkout, and
  // the controller starts the task as soon as worktree:create answers, so the channel must ask the
  // manager to answer only after the whole tree is checked out. Before the fix the option was absent.
  const createdWorktree = await clients[0].invoke('host', { channel: 'worktree:create', args: [{
    sessionId: 'remote-worktree', baseRepo: profile, name: 'remote', sourceBranch: 'main' }] });
  assert.equal(createdWorktree.ok, true, JSON.stringify(createdWorktree));
  assert.equal(worktreeCreates.length, 1);
  assert.equal(worktreeCreates[0].options.awaitFullCheckout, true);
  const detected = await clients[0].invoke('host', { channel: 'worktree:detect-cwd', args: [{ cwd: profile }] });
  assert.equal(detected.ok, true, JSON.stringify(detected));
  assert.equal(detected.result.gitInstalled, true);
  assert.equal(detected.result.isGitRepo, false);
  assert.equal(detected.result.supportsRecoveryKeyDiscard, true);
  assert.equal(detected.result.supportsCheckout, false);
  // Adding a project continues into the remote draft: providers + defaults.
  const [providers, defaults] = await Promise.all([
    clients[0].invoke('host', { channel: 'maker:provider:list', args: [] }),
    clients[0].invoke('host', { channel: 'maker:get-new-maker-defaults', args: ['pi'] }),
  ]);
  assert.equal(providers.ok, true, JSON.stringify(providers));
  assert.equal(defaults.ok, true, JSON.stringify(defaults));
  assert.equal(typeof defaults.result, 'object');
  const sent = await clients[0].invoke('host', { channel: 'maker:send', args: ['task', 'hello', {}] });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  assert.equal(sent.result.accepted, true);
  assert.equal(sent.result.sessionId, 'task');
  assert.equal(sent.result.message, 'hello');
  assert.equal(sent.result.sendOpts.expectedClearBoundaryMs, null);
  assert.equal(sent.result.sendOpts.expectedInputGeneration, 0);
  const inTurn = await clients[0].invoke('host', { channel: 'maker:session-in-turn', args: ['task'] });
  assert.equal(inTurn.ok, true, JSON.stringify(inTurn));
  assert.equal(inTurn.result, false);
  const projection = await clients[0].invoke('host', { channel: 'maker:input:get-projection', args: ['task'] });
  assert.equal(projection.ok, true, JSON.stringify(projection));
  assert.equal(projection.result.sessionId, 'task');
  assert.equal(projection.result.turnInProgress, false);
  assert.equal(projection.result.inputDeliveryVersion, undefined);
  const removalPreview = await clients[0].invoke('host', { channel: 'worktree:removal-preview', args: ['task'] });
  assert.deepEqual(removalPreview, { ok: true, result: { hasWorktree: false, dirty: false } });
  const closed = await clients[0].invoke('host', { channel: 'maker:close-session', args: ['task'] });
  assert.equal(closed.ok, true, JSON.stringify(closed));
  assert.deepEqual(closedSessions, ['task']);
  const archived = await clients[0].invoke('host', { channel: 'local-db:sessions:patch-meta', args: ['task', { status: 'archived', pinnedAt: null }] });
  assert.deepEqual(archived, { ok: true, result: { id: 'task', status: 'archived', pinnedAt: null } });
  assert.deepEqual(metaPatches.at(-1), { id: 'task', patch: { status: 'archived', pinnedAt: null }, options: undefined });
  const deleted = await clients[0].invoke('host', { channel: 'local-db:sessions:patch-meta', args: ['task', { status: 'deleted', deleteTarget: 'task' }] });
  assert.deepEqual(deleted, { ok: true, result: { id: 'task', status: 'deleted' } });
  assert.deepEqual(metaPatches.at(-1), { id: 'task', patch: { status: 'deleted' }, options: { deleteTarget: 'task' } });
  const badField = await clients[0].invoke('host', { channel: 'local-db:sessions:patch-meta', args: ['task', { workingDir: '/tmp' }] });
  assert.equal(badField.ok, false);
  const badDiscard = await clients[0].invoke('host', { channel: 'local-db:sessions:patch-meta', args: ['task', { status: 'archived', discardWorktreeChanges: true }] });
  assert.equal(badDiscard.ok, false);
  const genTitle = await clients[0].invoke('host', { channel: 'maker:generate-title', args: [{ message: 'hello', agentKind: 'claude-code', sessionId: 'task' }] });
  assert.deepEqual(genTitle, { ok: true, result: { title: 'Gen title' } });
  const regenTitle = await clients[0].invoke('host', { channel: 'maker:regenerate-title', args: [{ sessionId: 'task' }] });
  assert.deepEqual(regenTitle, { ok: true, result: { title: 'Regen title' } });
  assert.deepEqual(titleCalls, [['generate', { message: 'hello', agentKind: 'claude-code', sessionId: 'task' }], ['regenerate', { sessionId: 'task' }]]);
  const chosen = await clients[0].invoke('host', { channel: 'maker:apply-new-maker-draft-pref', args: [{
    agent: 'pi', providerId: 'inferx', modelId: 'kimi-k3.1-pro', active: true,
    markModelChoice: true, selectDraftAgent: true, effort: 'max', fast: true, thinking: false,
  }] });
  assert.equal(chosen.ok, true, JSON.stringify(chosen));
  assert.equal(chosen.result.model, 'kimi-k3.1-pro');
  assert.equal(chosen.result.providerId, 'inferx');
  assert.equal(chosen.result.effort, 'max');
  assert.equal(chosen.result.fastMode, true);
  const worktree = await clients[0].invoke('host', { channel: 'maker:apply-new-maker-worktree-pref', args: [{ worktreeEnabled: true }] });
  assert.equal(worktree.ok, true, JSON.stringify(worktree));
  assert.equal(worktree.result.pi.worktreeEnabled, true);
  const branch = await clients[0].invoke('host', { channel: 'maker:apply-new-maker-worktree-branch-pref', args: [{ baseRepo: '/project', sourceBranch: 'main' }] });
  assert.equal(branch.ok, true, JSON.stringify(branch));
  assert.equal(branch.result.sourceBranch, 'main');
  const branchRead = await clients[0].invoke('host', { channel: 'maker:get-new-maker-worktree-branch-pref', args: [{ baseRepo: '/project' }] });
  assert.equal(branchRead.ok, true, JSON.stringify(branchRead));
  assert.equal(branchRead.result.sourceBranch, 'main');
  const relativeBranch = await clients[0].invoke('host', { channel: 'maker:apply-new-maker-worktree-branch-pref', args: [{ baseRepo: 'relative/repo', sourceBranch: 'main' }] });
  assert.equal(relativeBranch.ok, false, JSON.stringify(relativeBranch));
  assert.match(relativeBranch.error?.message ?? '', /baseRepo must be absolute/);
  const emptyBranch = await clients[0].invoke('host', { channel: 'maker:apply-new-maker-worktree-branch-pref', args: [{ baseRepo: '/project', sourceBranch: '' }] });
  assert.equal(emptyBranch.ok, false, JSON.stringify(emptyBranch));
  assert.match(emptyBranch.error?.message ?? '', /sourceBranch is invalid/);
  const safety = await clients[0].invoke('host', { channel: 'maker:git-safety:get', args: [] });
  assert.equal(safety.ok, true, JSON.stringify(safety));
  assert.equal(safety.result.mode, 'existing-git');
  for (const [channel, args] of [
    ['maker:set-effort', ['task', 'low']],
    ['maker:set-permission-mode', ['task', 'auto']],
    ['maker:set-plan-mode', ['task', true]],
    ['maker:set-fast-mode', ['task', true]],
    ['maker:set-thinking-enabled', ['task', false]],
  ]) {
    const reply = await clients[0].invoke('host', { channel, args });
    assert.equal(reply.ok, true, `${channel}: ${JSON.stringify(reply)}`);
  }
  const extraDirs = await clients[0].invoke('host', { channel: 'maker:set-extra-dirs', args: ['task', ['/project/library']] });
  assert.equal(extraDirs.ok, true, JSON.stringify(extraDirs));
  assert.deepEqual(extraDirs.result, ['/project/library']);
  // A full round trip from the desktop controller must preview and mutate the Host's project.
  const projectArchive = input => clients[2].invoke('host', { channel: 'local-db:sessions:project-archive',
    args: [{ directory: '/project', ...input }] });
  const removal = await projectArchive({ action: 'archiveOnRemoval', operation: 'apply', sessionId: 'task' });
  assert.equal(removal.ok, false, 'project removal is local to the owning desktop');
  const preview = await projectArchive({ action: 'archive', operation: 'preview' });
  assert.equal(preview.ok, true, JSON.stringify(preview));
  assert.deepEqual(preview.result, [{ id: 'task', hasWorktree: false, blocked: null }]);
  for (const [action, expected] of [['archive', 'archived'], ['unarchive', 'active']]) {
    const result = await projectArchive({ action, operation: 'apply', sessionId: 'task' });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.result, 'updated');
    assert.equal(sqlite.prepare("SELECT status FROM sessions WHERE id='task'").pluck().get(), expected);
  }
  // Device Link integration: unlike the upstream round trip above, the Host can
  // share a profile with Desktop. §3.2: guard the read/write split and the race
  // after entry using the existing remote dispatcher and a byte-for-byte DB check.
  await t.test('project archive allows previews while held and refuses writes at entry and after preflight', async () => {
    const before = sqlite.serialize();
    const assertRefused = async action => {
      const reply = await projectArchive({ action, operation: 'apply', sessionId: 'task' });
      assert.equal(reply.ok, false, JSON.stringify(reply));
      assert.match(JSON.stringify(reply.error), /PRECONDITION_FAILED.*HOST_PROFILE_IN_USE_BY_DESKTOP/);
      assert.deepEqual(sqlite.serialize(), before);
    };
    try {
      held = projectHold;
      const whileHeld = await projectArchive({ action: 'archive', operation: 'preview' });
      assert.equal(whileHeld.ok, true, JSON.stringify(whileHeld));
      assert.deepEqual(whileHeld.result, preview.result);
      await assertRefused('archive');
      await assertRefused('unarchive');
      held = null;
      // Discover occupation during the shared membership check inside the task lock.
      holdBeforeProjectWrite = true;
      await assertRefused('archive');
    } finally {
      holdBeforeProjectWrite = false;
      held = null;
    }
  });
  // 2026-11-18: exercise the real Host registry over the existing integration relay.
  // A positive controller window on either picker channel or Skill preparation must fail before applying it.
  const numericSelections = [
    { channel: 'maker:set-model', args: ['task', 'small', null, null, { effort: null, fastMode: false, confirmedContextWindow: 100 }] },
    { channel: 'maker:switch-session-agent', args: ['task', 'claude-code', 'small', null, null, false, { confirmedContextWindow: 100 }] },
    { channel: 'maker:session:prewarm', args: ['task', { purpose: 'pi-skill-dispatch', workingDir: '/project', model: 'pi-test', pendingPiRoute: {}, confirmedContextWindow: 100 }] },
  ];
  for (const selection of numericSelections) {
    const rejected = await clients[0].invoke('host', selection);
    assert.equal(rejected.ok, false);
    assert.match(rejected.error.message, /PRECONDITION_FAILED/);
  }
  assert.deepEqual(modelChoices, []);
  const stage = await clients[0].invoke('host', { channel: 'maker:set-model', args: ['task', 'small'] });
  assert.deepEqual(stage.result, { deferred: true });
  assert.deepEqual(modelChoices, [{ id: 'task', model: 'small', origin: 'owner' }]);

  const prepared = await clients[2].invoke('host', { channel: 'maker:session:prewarm',
    args: ['task', { purpose: 'pi-skill-dispatch', workingDir: '/project' }] });
  assert.deepEqual(prepared.result, { accepted: true, piRuntimePrepared: true }, JSON.stringify(prepared));
  const switched = await clients[2].invoke('host', { channel: 'maker:session:prewarm',
    args: ['task', { purpose: 'pi-skill-dispatch', workingDir: '/project', model: 'pi-test', pendingPiRoute: { nextInputChars: 45_000 } }] });
  assert.deepEqual(switched.result, { accepted: true, piRuntimePrepared: true, pendingRouteApplied: true });
  const unsupported = await clients[2].invoke('host', { channel: 'maker:session:prewarm',
    args: ['task', { purpose: 'pi-skill-dispatch', workingDir: '/project', model: 'pi-test', pendingPiRoute: { agentDeviceId: 'other' } }] });
  assert.equal(unsupported.ok, false);

  // PR 13686 / integration: Desktop falls back to update-text after full editing is declined.
  const editOpts = { expectedClearBoundaryMs: null };
  const editArgs = ['task', 'queued'];
  const controller = clients[2];
  const fullEdit = await controller.invoke('host', { channel: 'maker:input:update-content', args: [...editArgs, { text: 'edited' }] });
  assert.equal(fullEdit.error?.code, 'CHANNEL_NOT_ALLOWED');
  const editLock = await controller.invoke('host', { channel: 'maker:input:set-edit-lock', args: [...editArgs, true, editOpts] });
  assert.deepEqual(editLock.result, { sessionId: 'task', clientId: 'queued', locked: true, opts: editOpts });
  const edit = await controller.invoke('host', { channel: 'maker:input:update-text', args: [...editArgs, 'edited', null, null, editOpts] });
  assert.deepEqual(edit.result, { sessionId: 'task', clientId: 'queued', text: 'edited', opts: editOpts });

  // A phone asks the v1 channel, as the desktop answers it: flat USD fields, CNY quotes left out.
  const v1 = await clients[0].invoke('host', { channel: 'maker:usage:model-pricing', args: [] });
  assert.deepEqual(v1.result, { 'usd-model': { inputUsdPerMtok: 3, outputUsdPerMtok: 15 } }, JSON.stringify(v1));
  const received = clients.map(() => []);
  clients.forEach((client, i) => client.onFrame(frame => { if (frame.kind === 'push') received[i].push(frame); }));
  duplicateNext = true;
  const queued = await clients[0].invoke('host', { channel: 'maker:input:enqueue', args: ['task', { clientId: 'single', text: 'one' }] });
  assert.equal(queued.ok, true, JSON.stringify(queued));
  assert.equal(writes, 1, 'a retransmitted frame must not execute twice');
  assert.equal(source.deviceId, 'ios');
  assert.equal(source.platform, 'mobile');
  await waitFor(() => received.every(frames => frames.some(frame => frame.payload.channel === 'maker:input:projection')));
  // Saved error rows must reach the channel desktop and mobile already listen on.
  hub.publish({ type: 'error_persisted', sessionId: 'task', persistId: 'err' });
  await waitFor(() => received.every(frames => frames.some(frame => frame.payload.channel === 'local-db:session:error-persisted')));
  // Usage pushes are now forwarded through the Host's device-link tap (phase 1 filter lifted).
  const tapScope = broadcastTap.captureDataOwnerBroadcastScope();
  const forwardedUsageProbes = [
    'usage:session-spend-changed',
    'usage:session-tokens-changed',
    'usage:message-turn-cost',
    'usage:codex-account-changed',
    'usage:claude-subscription-changed',
  ];
  for (const channel of forwardedUsageProbes) broadcastTap.tapWindowBroadcast(channel, { sessionId: 'task' }, tapScope.ownerStamp);
  broadcastTap.tapWindowBroadcast('local-db:session:error-persisted', { sessionId: 'task', persistId: 'tap-probe' }, tapScope.ownerStamp);
  await waitFor(() => received.every(frames => frames.some(frame => JSON.stringify(frame).includes('tap-probe'))));
  // Account-level usage pushes (codex/claude) stage through LatestStatePushStage (~250ms); wait for all probes.
  await waitFor(() => received.every(frames => {
    const receivedUsageChannels = frames.filter(frame => String(frame.payload?.channel ?? '').startsWith('usage:')).map(frame => frame.payload.channel);
    return forwardedUsageProbes.every(channel => receivedUsageChannels.includes(channel));
  }));
  for (const frames of received) {
    const receivedUsageChannels = frames.filter(frame => String(frame.payload?.channel ?? '').startsWith('usage:')).map(frame => frame.payload.channel);
    for (const channel of forwardedUsageProbes) {
      assert.ok(receivedUsageChannels.includes(channel), `expected ${channel} to be forwarded`);
    }
  }
  // An agent event reaches every controller as the Host publishes it for its clients: the desktop's
  // renderer-boundary projection, without the proxy credential or Host lifecycle fields.
  const browserEvent = { type: 'tool_use', sessionTurnGeneration: 3, sessionInstanceId: 'fixture-runtime', turnAttemptToken: 'fixture-attempt',
    data: { toolUseId: 'browse-remote', toolName: 'mcp__cindy_browser__call_tool',
      input: { name: 'browser', args: { action: 'open', proxyServer: 'http://fixture-user:fixture-pass@proxy.test:8080' } } } };
  publishAgentEvent(hub, 'task', browserEvent, { inputClientId: 'single' });
  const carries = frame => JSON.stringify(frame).includes('browse-remote');
  await waitFor(() => received.every(frames => frames.some(carries)));
  for (const frames of received) {
    const pushed = frames.filter(carries);
    assert.equal(JSON.stringify(pushed).includes('fixture-pass'), false);
    assert.equal(JSON.stringify(pushed).includes('fixture-attempt'), false);
    assert.ok(JSON.stringify(pushed).includes(JSON.stringify(redactEventForRenderer(browserEvent).data)));
  }
  // Desktop connection lifetime must not own the Host/mobile connection. Keep a
  // mobile write admitted while the old desktop disconnects; the replacement
  // reads the same Host without replaying the mobile operation.
  hold = new Promise(resolve => { release = resolve; });
  const mobileWrite = clients[0].invoke('host', { channel: 'maker:input:enqueue', args: ['task', { clientId: 'during-handoff', text: 'still connected' }] });
  await waitFor(() => writes === 2);
  const startedAt = Date.now() - 252000;
  sqlite.prepare('UPDATE sessions SET active_turn_started_at=? WHERE id=?').run(startedAt, 'task');
  clients[2].stop();
  await waitFor(() => !sockets.has('desktop'));
  release();
  assert.equal((await mobileWrite).ok, true);
  await waitFor(() => received[0].some(frame => frame.payload.channel === 'maker:input:projection'
    && frame.payload.payload.pendingQueue?.[0]?.clientId === 'during-handoff'));
  assert.equal(host.state().status, 'online');
  assert.equal(clients[0].getStatus(), 'online');
  clients[2] = await connect('desktop');
  const clock = await clients[2].invoke('host', { channel: 'local-db:sessions:get', args: ['task'] });
  assert.equal(clock.result.activeTurnStartedAt, startedAt);
  assert.ok(clock.result.turnElapsedMs >= 252000 && clock.result.turnElapsedMs <= Date.now() - startedAt);
  sqlite.prepare('UPDATE sessions SET last_turn_ended_at=? WHERE id=?').run(startedAt + 252731, 'task');
  assert.equal(writes, 2, 'reattaching the desktop must not replay mobile writes');
  hold = undefined;
  // Coexistence plan A: while a desktop uses the profile, a phone's send, a new task and a plugin
  // page's call are refused with the typed reason, and none reaches its handler; reads still answer.
  held = 'HOST_PROFILE_IN_USE_BY_DESKTOP: held for this test';
  for (const [channel, args] of [['maker:input:enqueue', ['task', { clientId: 'held', text: 'refused' }]],
    ['maker:send', ['task', 'held']], ['maker:set-extra-dirs', ['task', []]], ['maker:create-session', [{}]], ['fs:mkdir-p', [{ path: path.join(profile, 'held-project') }]], ['maker:session:prewarm', ['task', { purpose: 'pi-skill-dispatch', workingDir: '/project' }]],
    [MCP_APPS_INVOKE, ['task', {}]], [PLUGIN_OAUTH_CHANNEL, [{}]]]) {
    const reply = await clients[0].invoke('host', { channel, args });
    assert.equal(reply.ok, false, `${channel}: ${JSON.stringify(reply)}`);
    // The dispatcher answers every plugin OAuth failure with its own fixed text (dispatch.ts:5148).
    if (channel !== PLUGIN_OAUTH_CHANNEL)
      assert.ok(JSON.stringify(reply.error).includes('HOST_PROFILE_IN_USE_BY_DESKTOP'), `${channel}: ${JSON.stringify(reply)}`);
  }
  assert.deepEqual([writes, created, appCalls, oauthCalls, piPrewarms], [2, 0, 0, 0, 2], 'nothing reached a handler while held');
  assert.equal((await clients[0].invoke('host', { channel: 'local-db:sessions:get', args: ['task'] })).ok, true, 'reads still answer');
  // A controller closing its link still cancels its pending plugin authorizations while held: that
  // cancel only drops in-memory requests (plugin-oauth/runtime.ts invalidatePluginOauth), no stored sign-in.
  clients[2].closeLink('host', 'user');
  await waitFor(() => oauthCancelled.includes('desktop'));
  await clients[2].openLink('host', { controllerName: 'desktop', protocolVersion: PROTOCOL_VERSION, appVersion: 'test' });
  held = null;
  // Released, a remote plugin authorization reaches the plugin OAuth entry again.
  assert.equal((await clients[0].invoke('host', { channel: PLUGIN_OAUTH_CHANNEL, args: [{}] })).ok, true);
  assert.equal(oauthCalls, 1);
  // L343 / integration: a metadata refresh reaches the attached window through
  // SSE. A detail subscriber gets the original and next rows without the
  // refresh, which older Mobile code can mistake for a delayed input.
  await t.test('keeps a context recovery notice off Device Link and in attached windows and history', async t => {
    const [ios, android] = clients;
    const subscribe = (client, topics) => client.invoke('host', {
      channel: 'device-link:subscribe', args: [{ topics }],
    });
    assert.equal((await subscribe(ios, ['session:task'])).ok, true);
    assert.equal((await subscribe(android, ['session:other-task'])).ok, true);
    // A view acknowledgement only extends the group that is actually open, and never reads Chat Server.
    const viewTopic = botGroupViewTopic(groupId);
    const readsBeforeView = groupReads.length;
    assert.equal((await subscribe(ios, [viewTopic])).ok, true);
    assert.equal(hasGroupViewer(groupId), true);
    assert.equal(hasGroupViewer(), false, 'a detail hold does not keep the list alive');
    canRegister = false;
    try { assert.equal(hasGroupViewer(groupId), false); } finally { canRegister = true; }
    assert.equal((await ios.invoke('host', { channel: 'device-link:unsubscribe',
      args: [{ topics: [viewTopic] }] })).ok, true);
    assert.equal(hasGroupViewer(groupId), false);
    assert.equal(groupReads.length, readsBeforeView);

    const events = [[], []];
    const readers = [ios, android].map((client, index) => client.onFrame(env => {
      if (env.kind === 'push' && env.src === 'host') events[index].push(env.payload);
    }));
    t.after(() => readers.forEach(off => off()));

    const attached = [];
    let connected = false;
    const server = createHostServer({ instanceId: 'fixture', token: 'synthetic-stream', events: hub, service });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const stop = startHostEventBridge({
      baseUrl: `http://127.0.0.1:${server.address().port}`, token: 'synthetic-stream',
      onConnectionState: state => { connected = state.status === 'connected'; },
      broadcast() {},
      onMessageCreated: event => attached.push(event),
    });
    t.after(async () => {
      stop();
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    });
    await waitFor(() => connected);

    sqlite.prepare(`INSERT INTO messages
      (id, session_id, client_id, role, content, agent_meta, created_at)
        VALUES ('fixed-row', 'task', 'original', 'user', '"继续"', '{}', ?)`)
      .run(Date.parse('2026-01-01T00:00:01.000Z'));
    const [stored] = await db.drizzle.select().from(messages).where(eq(messages.id, 'fixed-row'));
    const original = messageToCamel(stored);
    const publish = (row) => hub.publish({ type: 'message_created', sessionId: row.sessionId, messageId: row.id, message: row });
    publish(original);
    const writes = [];
    const logger = { info() {}, warn() {} };
    const recovery = createHostContextRecoveryRollover({ publish: hub.publish, log: logger }, {
      assertCurrent: () => assert.equal(getCurrentDbClientSnapshot()?.client, db),
      drainHistories: () => assert.fail('the pending queue owns recovery'),
      behindDurableWrites: (_id, _label, write) => {
        const pending = Promise.resolve().then(write);
        writes.push(pending);
        return pending;
      },
      coordinator: {
        hasPendingQueuedWork: () => true,
        skippedOversizedInputClientId: (_id, claim) => claim.inputClientId,
        clearError() {},
      },
    });
    const claim = { instanceId: 'fixture', generation: 3, inputClientId: 'original' };
    assert.equal(recovery.claim('task', claim), 'claimed');
    assert.equal(await recovery.tryRecover('task', { reason: 'context-overflow' }, claim), true);
    await Promise.all(writes);

    // Later rows on both subscribed topics are barriers, including for the
    // mobile diagnostic replay of these exact frames.
    const next = { ...original, id: 'next-row', clientId: 'next', content: 'the actual question',
      createdAt: '2026-01-01T00:00:03.000Z' };
    publish(next);
    publish({ ...original, id: 'other-row', clientId: 'other-input', sessionId: 'other-task' });
    await waitFor(() => events[0].some(event => event.payload?.message?.id === next.id)
      && events[1].some(event => event.payload?.sessionId === 'other-task')
      && attached.some(event => event.messageId === next.id));
    const forSessions = list => list.filter(event => ['task', 'other-task'].includes(event.payload?.sessionId));
    const mobileFrames = forSessions(events[0]);
    t.diagnostic('L343 Device Link rows ' + JSON.stringify(mobileFrames));
    const attachedRows = attached.filter(event => event.sessionId === 'task');
    const refreshed = { ...original, agentMeta: { inputNotice: 'oversized-input-skipped' } };
    assert.deepEqual(attachedRows.map(({ messageId, message }) => [messageId, message]),
      [[original.id, original], [original.id, refreshed], [next.id, next]]);
    assert.deepEqual(Object.keys(attachedRows[1]).sort(), ['message', 'messageId', 'seq', 'sessionId', 'type']);
    const history = await ios.invoke('host', { channel: 'local-db:messages:list', args: ['task'] });
    assert.equal(history.ok, true);
    assert.deepEqual(history.result.map(({ id, clientId, agentMeta }) => [id, clientId, agentMeta]),
      [[original.id, original.clientId, refreshed.agentMeta]]);
    assert.deepEqual(mobileFrames.map(({ channel, payload }) => [channel, payload.message]), [
      ['local-db:messages:created', original], ['local-db:messages:created', next],
    ]);
    assert.deepEqual(forSessions(events[1]).map(({ channel, payload }) => [channel, payload.sessionId]), [
      ['local-db:messages:created', 'other-task'],
    ]);
  });
  // Integration: the existing v1 matrix accepted every reverse link and called
  // the verifier directly. This case runs the source's real inbound dispatcher
  // with control off, exercising the rejection before validation or mutation.
  await t.test('source control-off is explained for desktop and Host handoffs before any write', async () => {
    const connectPeer = (id, enabled) => new DeviceLinkClient({ getWsUrl: () => url,
      getToken: async () => `synthetic-${id}`,
      getHello: () => ({ deviceName: id, platform: 'darwin', appVersion: 'test', remoteControlEnabled: enabled }),
      createWebSocket: (address, headers) => new WebSocket(address, { headers }),
    });
    const source = connectPeer('receipt-source', false);
    const desktop = connectPeer('receipt-desktop', true);
    let sourceValidators = 0;
    let desktopWrites = 0;
    const bindDesktop = (peer, remoteControlEnabled, deps) => {
      const registry = createInvokeRegistry();
      registerSessionHandoffHandlers({
        handle: (channel, handler) => registry.register(channel, args => handler(undefined, ...args)),
      }, deps);
      const readDeviceLinkSettings = () => ({
        remoteControlEnabled, remoteDesktopEnabled: false, revokedControllers: [],
        disabledControlDeviceIds: [], lastKnownDeviceNames: {}, keepAwake: false,
      });
      const dispatch = createInboundDispatch({
        app: { getVersion: () => 'test' }, readDeviceLinkSettings,
        ...createRemoteControlAccess({ readDeviceLinkSettings }),
        ...botBoundary, ...sharedTaskDispatch, broadcastTap, setBroadcastTapListener: () => {},
        hasLocalChannel: registry.has,
        dispatchLocalInvoke(channel, args) {
          if (peer === source && args[0]?.action === 'validate-task-action') sourceValidators++;
          return registry.dispatch(channel, args);
        },
      });
      return dispatch.wireInboundDispatch(peer);
    };
    const write = async () => { desktopWrites++; throw new Error('receipt refusal must precede writing'); };
    const offSource = bindDesktop(source, false, { send: write });
    const offDesktop = bindDesktop(desktop, true, {
      send: write, sessionControl: { steerSession: write, updateQueuedMessage: write },
      validate: (device, input, _assertAccess, explainSourceControlDisabled) => verifyTaskActionReceiptRemotely(
        () => desktop.invoke(device, { channel: DL_SESSION_HANDOFF_CHANNEL, args: [{ action: 'validate-task-action', ...input }] }),
        input.release,
        explainSourceControlDisabled,
      ),
    });
    try {
      desktop.start();
      source.start();
      await Promise.all([source.waitUntilOnline(4000), desktop.waitUntilOnline(4000)]);
      let denials = 0;
      sockets.get('receipt-source').on('message', raw => {
        const frame = JSON.parse(raw.toString());
        if (frame.kind === 'invoke-result' && frame.payload?.error?.code === 'REMOTE_DISABLED') denials++;
      });
      const invoke = (deviceId, channel, args, options) => {
        options?.preSend?.();
        return source.invoke(deviceId, { channel, args });
      };
      const sender = async () => ({ sessionId: 'receipt-source-task', title: 'Receipt test' });
      const send = createRemoteSessionHandoff({ captureAccess: () => () => {}, invoke });
      const remote = createRemoteSessionControl({ captureAccess: () => () => {}, resolveSender: sender, invoke });
      const sqliteChanges = () => sqlite.prepare('SELECT total_changes() AS count').get().count;
      const before = { sqlite: sqliteChanges(), control: controlMutations.length, writes };
      async function expectSourceControlOff() {
        for (const deviceId of ['host', 'receipt-desktop']) {
          const target = { kind: 'remote', deviceId, sessionId: 'task' };
          const results = [
            await send(target, { sender, message: 'Remote input' }),
            await remote.steerSession({ ...target, message: 'Remote intervention' }),
            await remote.updateQueuedMessage({ ...target, queuedMessageId: 'fixture-item', message: 'Replacement' }),
          ];
          for (const result of results) assert.deepEqual(result, {
            ok: false, errorCode: 'UNSUPPORTED_CAPABILITY',
            message: 'Remote control is off on the computer that started this action. To continue, open the target task and perform the action there.',
          });
        }
      }
      await expectSourceControlOff();
      assert.equal(denials, 6, 'with stale presence the source admission rejects each reverse request');
      for (const target of ['host', 'receipt-desktop']) {
        sockets.get(target).send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'presence-changed', payload: {
          deviceId: 'receipt-source', platform: 'darwin', online: true, remoteControlEnabled: false,
        } }));
      }
      await expectSourceControlOff();
      assert.equal(denials, 6, 'with fresh control-off presence the client rejects before sending a reverse request');
      assert.equal(sourceValidators, 0);
      assert.deepEqual({ sqlite: sqliteChanges(), control: controlMutations.length, writes }, before);
      assert.equal(desktopWrites, 0);
    } finally {
      offSource(); offDesktop(); source.stop(); desktop.stop();
    }
  });
  /*
   * Test value (engineering-conventions §3.2)
   * Production entry: desktop createRemoteSessionHandoff → real Device Link → Node Host
   * registry and session opener. Earlier relay tests only covered direct controller
   * sends and returned CHANNEL_NOT_ALLOWED for a desktop capability probe.
   * Contract: cross-computer-task-action-receipt.md. Minimal input is that probe;
   * create, jump, revoked receipt and catalogs each have a different observable result.
   * Tier: integration, using the existing loopback relay and synthetic owner DB.
   */
  await t.test('desktop handoff negotiates catalogs, creates and queues with a live reverse receipt', async t => {
    const desktop = clients[2];
    const releases = [];
    const denyNextValidation = new Set();
    let beforeReceiptValidation = () => {};
    const off = desktop.onFrame(frame => {
      if (frame.kind === 'link-open') desktop.sendLinkAccept(frame.src, frame.id, {
        appVersion: 'test', allowlistHash: 'test', capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1],
      });
      if (frame.kind !== 'invoke' || frame.payload.channel !== DL_SESSION_HANDOFF_CHANNEL) return;
      const [input] = frame.payload.args;
      assert.equal(input.action, 'validate-task-action');
      if (!input.release) beforeReceiptValidation(input.targetSessionId);
      const validation = !input.release && denyNextValidation.delete(input.targetSessionId)
        ? Promise.resolve(false)
        : validateRemoteTaskActionReceipt(frame.src, input);
      void validation.then(valid => {
        if (input.release) releases.push({ target: input.targetSessionId, valid, held: Boolean(held) });
        desktop.sendInvokeResult(frame.src, frame.id, {
          ok: true, result: { valid, ...(input.release ? { released: valid } : {}) },
        });
      });
    });
    try {
      const handoff = args => desktop.invoke('host', { channel: DL_SESSION_HANDOFF_CHANNEL, args });
      const support = await handoff([{ action: 'task-action-capability' }]);
      assert.equal(support.ok, true, JSON.stringify(support));
      assert.equal(support.result.ordinaryCreateVersion, 1);
      assert.equal(support.result.ordinaryCreatePluginEngine, undefined);
      assert.equal(support.result.projectCatalogVersion, 1);
      assert.equal(support.result.taskActionVersion, 1);
      assert.equal(support.result.sessionControlVersion, 1);

      await t.test('a deleted task with an unmatched start has no interruption in the Host runtime probe', async () => {
        await db.drizzle.insert(sessions).values({
          id: 'deleted-control', source: 'desktop', status: 'deleted', agentKind: 'pi',
          createdAt: 1, updatedAt: 302, activeTurnStartedAt: 301, lastTurnEndedAt: 300,
        });
        const result = await handoff([{ action: 'get-runtime', sessionId: 'deleted-control' }]);
        assert.equal(result.result?.ok, true, JSON.stringify(result));
        const { recordStatus, phase, currentTurnActive, attention } = result.result.runtime;
        assert.deepEqual({ recordStatus, phase, currentTurnActive, attention },
          { recordStatus: 'deleted', phase: 'idle', currentTurnActive: false, attention: false });
      });

      await t.test('does not flag a deleted task with a retained error in the Host runtime probe', async () => {
        const sessionId = 'deleted-with-error';
        await db.drizzle.insert(sessions).values({
          id: sessionId, source: 'desktop', status: 'deleted', agentKind: 'pi',
          createdAt: 1, updatedAt: 201, activeTurnStartedAt: 100, lastTurnEndedAt: 200,
        });
        await db.drizzle.insert(messages).values({
          id: 'historical-error', clientId: 'historical-error', sessionId,
          role: 'error', content: '{"message":"historical"}', createdAt: 200,
        });
        const result = await handoff([{ action: 'get-runtime', sessionId }]);
        assert.equal(result.result?.ok, true, JSON.stringify(result));
        const { recordStatus, phase, currentTurnActive, attention, currentActionSummary, lastActivityAtMs } = result.result.runtime;
        assert.deepEqual({ recordStatus, phase, currentTurnActive, attention, currentActionSummary, lastActivityAtMs }, {
          recordStatus: 'deleted', phase: 'idle', currentTurnActive: false,
          attention: false, currentActionSummary: null, lastActivityAtMs: 200,
        });
      });

      await t.test('Desktop Agent controls all ten Host v1 actions through Device Link', async () => {
        const directRuntime = await handoff([{ action: 'get-runtime', sessionId: 'task' }]);
        assert.equal(directRuntime.ok, true, JSON.stringify(directRuntime));
        const remote = createRemoteSessionControl({
          captureAccess: () => () => {},
          resolveSender: async () => ({ sessionId: 'source-task', title: 'Desktop task' }),
          invoke: (_deviceId, channel, args, options) => {
            options?.preSend?.();
            return desktop.invoke('host', { channel, args });
          },
        });
        const read = await remote.getSessionRuntime('host', 'task');
        assert.equal(read.ok, true, JSON.stringify(read));
        assert.equal(read.runtime.effectiveProfile.model, 'fixture-model');
        const written = await remote.setSessionRuntime({ deviceId: 'host', sessionId: 'task',
          expectedGeneration: read.runtime.runtimeGeneration, patch: { model: 'fixture-next', agentDeviceId: 'host' } });
        assert.equal(written.ok, true, JSON.stringify(written));
        assert.equal((await remote.getSessionRuntime('host', 'task')).runtime.effectiveProfile.model, 'fixture-next');
        assert.equal(controlProfile.agentDeviceId, null, 'the Host device ID normalizes to local execution');
        assert.equal((await remote.stopSessionTurn('host', 'task')).status, 'requested');
        for (const action of ['pause', 'resume', 'retry', 'compact']) {
          const result = await remote.controlSession({ deviceId: 'host', sessionId: 'task', action });
          assert.equal(result.ok, true, `${action}: ${JSON.stringify(result)}`);
        }
        const queued = { clientId: 'control-q1', text: 'First queued input', persistedContent: 'First queued input',
          origin: { kind: 'session', senderSessionId: 'desktop::source-task', displayText: 'First queued input' },
          chatMessage: { clientId: 'control-q1', role: 'user', content: 'First queued input', createdAt: new Date().toISOString() } };
        controlItems.push(queued);
        const listed = await remote.listSessionQueue('host', 'task');
        assert.equal(listed.ok, true, JSON.stringify(listed));
        assert.deepEqual(listed.messages.map(row => row.queuedMessageId), ['control-q1']);
        assert.equal((await remote.updateQueuedMessage({ deviceId: 'host', sessionId: 'task', callerSessionId: 'source-task',
          queuedMessageId: 'control-q1', message: 'Edited queued input' })).ok, true);
        assert.equal(controlItems[0].text, 'Edited queued input');
        assert.equal((await remote.moveQueuedMessage({ deviceId: 'host', sessionId: 'task', callerSessionId: 'source-task',
          queuedMessageId: 'control-q1', position: 0 })).ok, true);
        assert.equal((await remote.steerQueuedMessage({ deviceId: 'host', sessionId: 'task', callerSessionId: 'source-task',
          queuedMessageId: 'control-q1' })).delivery, 'steered');
        assert.equal((await remote.cancelQueuedMessage({ deviceId: 'host', sessionId: 'task', callerSessionId: 'source-task',
          queuedMessageId: 'control-q1' })).ok, true);
        assert.equal(controlItems.length, 0);
        const steered = await remote.steerSession({ deviceId: 'host', sessionId: 'task', callerSessionId: 'source-task',
          message: 'Current-turn intervention' });
        assert.equal(steered.ok, true, JSON.stringify(steered));
        assert.deepEqual(controlMutations, ['set-runtime', 'stop-turn', 'pause', 'resume', 'interaction-resume', 'retry', 'compact',
          'queue-update', 'queue-move', 'queue-steer', 'queue-cancel', 'steer']);
        await db.drizzle.insert(sessions).values({ id: 'worker-control', source: 'desktop', status: 'active',
          orcaRole: 'worker', agentKind: 'pi', model: 'fixture-model', title: 'Worker fixture',
          workingDir: '/project', createdAt: 1, updatedAt: 1 }).run();
        const workerRead = await remote.getSessionRuntime('host', 'worker-control');
        assert.equal(workerRead.ok, true, JSON.stringify(workerRead));
        const workerWrite = await remote.setSessionRuntime({ deviceId: 'host', sessionId: 'worker-control',
          expectedGeneration: workerRead.runtime.runtimeGeneration, patch: { effort: 'high' } });
        assert.equal(workerWrite.ok, true, JSON.stringify(workerWrite));
        assert.deepEqual(read.runtime.routeSource, {
          kind: 'local', providerDeviceId: 'local', providerDeviceName: readHostDeviceName(), managedBy: null,
        });
        // #14179 / PR #15212 review: a plugin-engine task on the Host is not missing. set_session_runtime
        // must say the engine is unsupported (not NOT_FOUND) and must not write a runtime change.
        await db.drizzle.insert(sessions).values({ id: 'acp-control', source: 'desktop', status: 'active',
          agentKind: 'acp', model: 'fixture-model', title: 'Plugin engine fixture',
          workingDir: '/project', createdAt: 1, updatedAt: 1 }).run();
        const writesBefore = controlMutations.length;
        const pluginWrite = await remote.setSessionRuntime({ deviceId: 'host', sessionId: 'acp-control',
          patch: { effort: 'high' } });
        assert.equal(pluginWrite.ok, false, JSON.stringify(pluginWrite));
        assert.equal(pluginWrite.errorCode, 'UNSUPPORTED_CAPABILITY', JSON.stringify(pluginWrite));
        assert.equal(controlMutations.length, writesBefore, 'no runtime write for a plugin-engine task');
      });

      // Integration on the existing live relay: the earlier v1 matrix exercised only
      // an open write gate. Hold a profile with a durable queue, switch owner mid-call,
      // or target a local-looking Worker with a remote execution row.
      await t.test('a held profile serves v1 reads without restoring or writing the queue', async () => {
        const item = { clientId: 'held-item', text: 'Saved queue input', persistedContent: 'Saved queue input',
          createOpts: { agentKind: 'pi' }, chatMessage: { role: 'user', content: 'Saved queue input' } };
        const legacyItems = ['bot-dm:old', 'bot-delegation-start:old', 'bot-delegation-resume:old',
          'bot-delegation-unpause:old', 'bot-delegation-interject:old', 'bot-delegation-completion:valid']
          .map(clientId => ({ ...item, clientId }));
        await db.drizzle.insert(agentInputQueueSnapshots).values({
          sessionId: 'task', payload: JSON.stringify([item, ...legacyItems]), updatedAt: 1,
        }).run();
        await writeAccountBindings(['task:task'], 'openai', 'default');
        const previousProfile = controlProfile;
        controlProfile = { ...controlProfile, providerId: 'openai' };
        controlProviderGroupBound = true;
        const modelBindings = ownerScopedPath('model-group-session-bindings.json');
        assert.equal(bindModelGroupSession('task', { type: 'route', id: 'fixture-route' }, 'fixture-model'), true);
        fs.renameSync(modelBindings, `${modelBindings}.bak`);
        const sqliteChanges = () => sqlite.prepare('SELECT total_changes() AS count').get().count;
        const beforeSql = sqliteChanges();
        const before = controlMutations.length;
        controlQueueRestored = false;
        try {
          const assertSnapshotQueue = async () => {
            const queue = await handoff([{ action: 'list-queue', sessionId: 'task' }]);
            assert.equal(queue.result?.ok, true, JSON.stringify(queue));
            assert.deepEqual(queue.result.messages.map(({ queuedMessageId, content }) => [queuedMessageId, content]),
              [['held-item', 'Saved queue input'], ['bot-delegation-completion:valid', 'Saved queue input']]);
            assert.equal(controlQueueRestored, false, 'the read does not restore the cold coordinator');
          };
          // A cold read uses the durable snapshot even with the write gate open.
          await assertSnapshotQueue();
          assert.equal(sqliteChanges(), beforeSql);
          held = projectHold;
          const runtime = await handoff([{ action: 'get-runtime', sessionId: 'task' }]);
          assert.equal(runtime.result?.ok, true, JSON.stringify(runtime));
          assert.equal(runtime.result.runtime.routeSource.accountId, 'default');
          assert.equal(runtime.result.runtime.routeSource.managedBy, 'model-group', 'model group takes precedence');
          assert.equal(fs.existsSync(modelBindings), false, 'the read does not restore the model binding file');
          assert.equal(fs.existsSync(`${modelBindings}.bak`), true);
          await assertSnapshotQueue();
          const result = await handoff([{ action: 'control-session', sessionId: 'task', control: { action: 'pause' } }]);
          assert.equal(result.result?.ok, false, JSON.stringify(result));
          assert.equal(result.result.errorCode, 'TASK_ACTION_AUTHORIZATION_EXPIRED');
          assert.equal(controlMutations.length, before);
          assert.equal(sqliteChanges(), beforeSql);
        } finally {
          held = null;
          controlQueueRestored = true;
          controlProfile = previousProfile;
          controlProviderGroupBound = false;
          await db.drizzle.delete(agentInputQueueSnapshots).where(eq(agentInputQueueSnapshots.sessionId, 'task')).run();
        }
      });

      await t.test('a v1 runtime change admitted under an old owner cannot write after account switch', async () => {
        const before = controlGeneration;
        const storedEffort = () => sqlite.prepare('SELECT effort FROM sessions WHERE id = ?').get('worker-control').effort;
        const beforeEffort = storedEffort();
        beforeControlMetaRead = () => {
          beforeControlMetaRead = undefined;
          setCurrentDbClient(db, 'switched-owner');
        };
        try {
          const reply = await handoff([{ action: 'set-runtime', sessionId: 'worker-control', patch: { effort: 'low' } }]);
          assert.equal(reply.result?.errorCode, 'PRECONDITION_FAILED', JSON.stringify(reply));
          assert.equal(controlGeneration, before);
          assert.equal(storedEffort(), beforeEffort);
        } finally {
          beforeControlMetaRead = undefined;
          setCurrentDbClient(db, 'test-headless-owner');
        }
      });

      await t.test('a Worker proxy cannot accept v1 settings as a local execution task', async () => {
        await db.drizzle.insert(sessions).values({ id: 'proxy-control', source: 'desktop', status: 'active',
          orcaRole: 'worker', agentKind: 'pi', model: 'fixture-model', title: 'Worker proxy fixture',
          workingDir: '/project', createdAt: 1, updatedAt: 1 }).run();
        await db.drizzle.insert(orcaTeams).values({ id: 'proxy-control-team', leadSessionId: 'task', createdAt: 1, updatedAt: 1 }).run();
        await db.drizzle.insert(orcaWorkers).values({ id: 'proxy-control-worker', teamId: 'proxy-control-team',
          sessionId: 'proxy-control', executionDeviceId: 'another-device', remoteSessionId: 'actual-worker',
          createdAt: 1, updatedAt: 1 }).run();
        const before = controlGeneration;
        const storedEffort = () => sqlite.prepare('SELECT effort FROM sessions WHERE id = ?').get('proxy-control').effort;
        const beforeEffort = storedEffort();
        const reply = await handoff([{ action: 'set-runtime', sessionId: 'proxy-control', patch: { effort: 'low' } }]);
        assert.equal(reply.result?.errorCode, 'UNSUPPORTED_CAPABILITY', JSON.stringify(reply));
        assert.equal(controlGeneration, before);
        assert.equal(storedEffort(), beforeEffort);
      });

      await t.test('a lost v1 write reply remains unknown and never replays', async () => {
        let submitted = 0;
        const remote = createRemoteSessionControl({ captureAccess: () => () => {},
          resolveSender: async () => ({ sessionId: 'source-task' }),
          invoke: async (_deviceId, channel, args, options) => {
            options?.preSend?.();
            const result = await desktop.invoke('host', { channel, args });
            if (args[0].action === 'control-session') {
              submitted++;
              assert.equal(result.ok, true, JSON.stringify(result));
              throw Object.assign(new DeviceLinkError('INVOKE_TIMEOUT', 'reply lost after Host commit'), { inFlight: true });
            }
            return result;
          },
        });
        const result = await remote.controlSession({ deviceId: 'host', sessionId: 'task', action: 'pause' });
        assert.equal(result.errorCode, 'REMOTE_RESULT_UNKNOWN');
        assert.equal(submitted, 1);
        assert.equal(controlPaused, true, 'the committed state is recovered by reading rather than resending');
      });

      await db.drizzle.insert(recentWorkdirs).values({ path: profile, lastUsedAt: 1 }).run();
      const projects = await handoff([{ action: 'list-projects', options: { limit: 1 } }]);
      assert.equal(projects.result?.projects?.[0]?.workingDir, profile, JSON.stringify(projects));
      const models = await desktop.invoke('host', { channel: ORCA_REMOTE_WORKER_MODELS_CHANNEL, args: [{ agent: 'claude-code' }] });
      assert.equal(models.result?.claude_code?.[0]?.id, 'fixture-model', JSON.stringify(models));
      const worker = await desktop.invoke('host', { channel: ORCA_REMOTE_WORKER_CAPS_CHANNEL, args: [] });
      assert.equal(worker.error?.code, 'CHANNEL_NOT_ALLOWED');

      let lastWrite;
      let droppedReceiptTarget;
      let handoffWrites = 0;
      const send = createRemoteSessionHandoff({
        captureAccess: () => () => {},
        invoke: async (_id, channel, args) => {
          if (args[0].taskActionReceipt) {
            lastWrite = args[0];
            handoffWrites++;
          }
          const reply = await desktop.invoke('host', { channel, args });
          if (args[0].taskActionReceipt && args[0].sessionId === droppedReceiptTarget) {
            droppedReceiptTarget = undefined;
            throw Object.assign(new DeviceLinkError('INVOKE_TIMEOUT', 'Synthetic lost acknowledgement'), { inFlight: true });
          }
          return reply;
        },
      });
      const id = randomUUID();
      const sender = async () => ({ sessionId: 'source-task', title: 'Desktop task' });
      // Integration regression: when two connected sources serve the same model,
      // the persisted draft's provider must win over the catalog's default.
      const draft = await clients[0].invoke('host', { channel: 'maker:apply-new-maker-draft-pref', args: [{
        agent: 'claude-code', providerId: 'selected-provider', modelId: 'fixture-model',
        active: true, markModelChoice: true, selectDraftAgent: true,
      }] });
      assert.equal(draft.ok, true, JSON.stringify(draft));
      const create = await send({ deviceId: 'host', sessionId: id }, {
        sender, message: 'First delegated message',
        create: async () => ({ permissionMode: 'ask', projectDir: null }),
      });
      assert.equal(create.ok, true, JSON.stringify(create));
      assert.equal(create.wakeKind, 'created');
      assert.equal(hostHello?.deviceName, deviceName);
      assert.ok(hostHello?.deviceInfo?.osVersion);
      const [stored] = await db.drizzle.select().from(sessions).where(eq(sessions.id, id));
      assert.equal(stored.permissionMode, 'ask');
      assert.equal(stored.model, 'fixture-model');
      assert.equal(stored.providerId, 'selected-provider');
      assert.equal(create.providerId, 'selected-provider');
      const jump = await send({ deviceId: 'host', sessionId: id }, { sender, message: 'Follow-up message' });
      assert.equal(jump.wakeKind, 'queued', JSON.stringify(jump));
      assert.deepEqual(handoffQueue.map(({ id, item, handoff }) => [id, item.text, handoff.origin.senderSessionId]), [
        [id, 'First delegated message', 'desktop::source-task'], [id, 'Follow-up message', 'desktop::source-task'],
      ]);
      // Cross-device history is the read-only recovery path after DELIVERY_UNKNOWN.
      // Direct renderer history above does not exercise the MCP request, cursors,
      // or qualified IDs. One production sender read on a stored reply reproduces
      // the old CHANNEL_NOT_ALLOWED with this same loopback relay (integration tier).
      await db.drizzle.insert(messages).values([
        { id: 'handoff-user', sessionId: id, role: 'user', content: JSON.stringify('First delegated message'), createdAt: 10 },
        { id: 'handoff-reply', sessionId: id, role: 'assistant', content: JSON.stringify('Result from the Host'), createdAt: 10 },
      ]).run();
      const readHistory = (sessionId, cursor = null) => readChatHistoryMessages({
        sessionIds: [`host::${sessionId}`], workdir: null, fromMs: null, toMs: null, agentKind: null,
        roles: ['user', 'assistant'], includeRewound: false, limit: 1, cursor, order: 'asc',
      }, {
        invokeRemote: (deviceId, channel, args) => desktop.invoke(deviceId, { channel, args }),
        readLocal: () => assert.fail('A qualified ID must not fall back to local history'),
      });
      const firstPage = await readHistory(id);
      assert.equal(firstPage.ok, true, JSON.stringify(firstPage));
      assert.equal(firstPage.page.hasMore, true);
      assert.deepEqual(firstPage.page.items.map(row => [row.sessionId, row.role, row.content]),
        [[`host::${id}`, 'user', 'First delegated message']]);
      const secondPage = await readHistory(id, firstPage.page.nextCursor);
      assert.equal(secondPage.ok, true, JSON.stringify(secondPage));
      assert.equal(secondPage.page.hasMore, false);
      assert.deepEqual(secondPage.page.items.map(row => [row.sessionId, row.role, row.content]),
        [[`host::${id}`, 'assistant', 'Result from the Host']]);
      assert.equal((await readHistory('missing')).errorCode, 'NOT_FOUND');

      const unsupportedPlugin = await send({ deviceId: 'host', sessionId: randomUUID() }, {
        sender, message: 'Plugin engine task',
        create: async () => ({ permissionMode: 'ask', agentKind: 'acp', providerId: 'acp-plugin:antigravity:acp', model: 'gemini-4-neon', projectDir: null }),
      });
      assert.equal(unsupportedPlugin.ok, false, JSON.stringify(unsupportedPlugin));
      assert.equal(unsupportedPlugin.errorCode, 'REMOTE_UNSUPPORTED');
      const bypassPlugin = createRemoteSessionHandoff({
        captureAccess: () => () => {},
        invoke: async (_id, channel, args) => {
          const res = await desktop.invoke('host', { channel, args });
          if (args[0]?.action === 'task-action-capability' && res.ok && res.result)
            return { ...res, result: { ...res.result, ordinaryCreatePluginEngine: 1 } };
          return res;
        },
      });
      const hostRejectedPlugin = await bypassPlugin({ deviceId: 'host', sessionId: randomUUID() }, {
        sender, message: 'Bypassed plugin engine task',
        create: async () => ({ permissionMode: 'ask', agentKind: 'acp', providerId: 'acp-plugin:antigravity:acp', model: 'gemini-4-neon', projectDir: null }),
      });
      assert.equal(hostRejectedPlugin.ok, false, JSON.stringify(hostRejectedPlugin));
      assert.equal(hostRejectedPlugin.errorCode, 'UNSUPPORTED_CAPABILITY');
      assert.equal(handoffQueue.length, 2);

      await handoffQueue[1].handoff.taskActionDeliveryGuard.onSettled();
      await assert.rejects(handoffQueue[1].handoff.taskActionDeliveryGuard(), /TASK_ACTION_AUTHORIZATION_EXPIRED/);
      assert.equal((await handoff([lastWrite])).result?.errorCode, 'UNSUPPORTED_CAPABILITY');
      assert.equal(handoffQueue.length, 2);

      // Integration: the existing desktop sender/loopback fixture covered ordinary
      // targets. A visible companion must reject without appearing to be missing.
      await t.test('a visible buddy target reports unsupported without enqueueing', async () => {
        const targets = [
          { id: 'visible-buddy', source: 'bot', hiddenAt: null },
          { id: 'legacy-buddy', source: 'desktop', hiddenAt: null },
          { id: 'hidden-buddy', source: 'bot', hiddenAt: 1 },
        ];
        await db.drizzle.insert(sessions).values(targets.map(target => ({
          ...target, title: 'Fixture buddy', status: 'active', agentKind: 'cc', createdAt: 1, updatedAt: 1,
        }))).run();
        await db.drizzle.insert(botProfiles).values({
          id: 'fixture-buddy', displayName: 'Fixture buddy', status: 'active', createdAt: 1, updatedAt: 1,
        }).run();
        await db.drizzle.insert(botSessionLinks).values(targets.map(target => ({
          id: `link-${target.id}`, botId: 'fixture-buddy', sessionId: target.id, role: 'delegation', createdAt: 1,
          archivedAt: target.id === 'legacy-buddy' ? 1 : null,
        }))).run();
        bindHostUiText(() => ['zh-CN']);
        try {
          for (const sessionId of ['visible-buddy', 'legacy-buddy']) {
            const result = await send({ deviceId: 'host', sessionId }, { sender, message: 'A buddy delegation' });
            assert.deepEqual(result, {
              ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: '当前服务器或电脑暂不支持此操作。',
            }, sessionId);
          }
          for (const sessionId of ['hidden-buddy', 'no-such-buddy']) {
            const result = await send({ deviceId: 'host', sessionId }, { sender, message: 'A buddy delegation' });
            assert.equal(result.errorCode, 'NOT_FOUND');
          }
          assert.equal(handoffQueue.length, 2);
        } finally {
          configureUiText((_key, fallback) => fallback);
        }
      });

      /*
       * Test value (engineering-conventions §3.2): the real Desktop sender over Device Link must
       * deliver to an active canonical task only when this Host is the account's registered home.
       * The B1 receiver rejects every buddy even when its own actor names this device. The
       * smallest missing input is one active canonical task and one same-account sender. Tier:
       * integration, reusing this file's relay and isolated SQLite owner fixture.
       */
      await t.test('delivers to a buddy canonical task only at its registered home', async () => {
        const sessionId = 'b2-home-canonical';
        const persisted = [];
        const previousEnqueue = enqueueHandoff;
        await db.drizzle.insert(sessions).values({ id: sessionId, title: 'Fixture buddy', source: 'bot',
          status: 'active', agentKind: 'cc', createdAt: 1, updatedAt: 1 }).run();
        await db.drizzle.insert(botSessionLinks).values({ id: 'b2-home-link', botId: 'home-bot',
          sessionId, role: 'canonical', createdAt: 1 }).run();
        const input = createInputQueue({
          hub,
          getMaker: () => ({ getSession: () => undefined }),
          getOwner: getCurrentDbClientSnapshot,
          readSession: async id => {
            const [row] = await db.drizzle.select().from(sessions).where(eq(sessions.id, id)).limit(1);
            return { ...row, companionReady: id === sessionId && homeBotDeviceId === 'host' };
          },
          persistQueueSnapshot: (_id, snapshot) => { persisted.push(snapshot); },
        });
        enqueueHandoff = input.enqueue;
        try {
          // Exercise admission and queue persistence; the fixture does not start any model.
          await input.setInteractionLock(sessionId, 'test-runtime-busy', true);
          const delivered = await send({ deviceId: 'host', sessionId }, {
            sender, message: 'Continue the buddy task',
          });
          assert.equal(delivered.ok, true, JSON.stringify(delivered));
          assert.deepEqual(input.projection(sessionId).pendingQueue.map(item => item.text), ['Continue the buddy task']);
          assert.ok(persisted.length > 0, 'the queue was saved before success returned');
          const afterFirst = persisted.length;
          const repeat = await handoff([lastWrite]);
          assert.equal(repeat.result?.ok, false);
          assert.equal(persisted.length, afterFirst, 'the same receipt cannot enqueue twice');

          droppedReceiptTarget = sessionId;
          const beforeUncertain = handoffWrites;
          const uncertain = await send({ deviceId: 'host', sessionId }, {
            sender, message: 'Acknowledge this only once',
          });
          assert.equal(uncertain.errorCode, 'DELIVERY_UNKNOWN', JSON.stringify(uncertain));
          const afterDelivery = persisted.length;
          const history = await readHistory(sessionId);
          assert.equal(history.ok, true, JSON.stringify(history));
          assert.deepEqual(history.page.items, [], 'a queued message is not yet proved by history');
          assert.equal(handoffWrites, beforeUncertain + 1, 'the sender reads without replaying the write');
          assert.equal(persisted.length, afterDelivery);
          assert.deepEqual(input.projection(sessionId).pendingQueue.map(item => item.text),
            ['Continue the buddy task', 'Acknowledge this only once']);

          homeBotDeviceId = 'laptop';
          companionEntry.invalidate();
          const remote = await send({ deviceId: 'host', sessionId }, {
            sender, message: 'Do not run the other home’s buddy',
          });
          assert.equal(remote.errorCode, 'UNSUPPORTED_CAPABILITY');
          assert.equal(persisted.length, afterDelivery);

          homeBotDeviceId = 'host';
          companionEntry.invalidate();
          let validations = 0;
          beforeReceiptValidation = target => {
            if (target === sessionId && ++validations === 2) {
              // The second proof is requested after target validation and before enqueue.
              homeBotDeviceId = 'laptop';
              companionEntry.invalidate();
            }
          };
          const moved = await send({ deviceId: 'host', sessionId }, {
            sender, message: 'Home moves before the durable queue write',
          });
          assert.equal(moved.errorCode, 'HOST_NOT_READY', JSON.stringify(moved));
          assert.equal(persisted.length, afterDelivery);
          assert.ok(releases.some(release => release.target === sessionId && release.valid), 'refusal releases the receipt');

          homeBotDeviceId = 'host';
          companionEntry.invalidate();
          validations = 0;
          beforeReceiptValidation = target => {
            if (target === sessionId && ++validations === 2) companionProfileHoldGeneration++;
          };
          const heldDuringAdmission = await send({ deviceId: 'host', sessionId }, {
            sender, message: 'Profile ownership changes before the durable queue write',
          });
          assert.equal(heldDuringAdmission.errorCode, 'HOST_NOT_READY', JSON.stringify(heldDuringAdmission));
          assert.equal(persisted.length, afterDelivery);

          beforeReceiptValidation = () => {};
          companionEntry.invalidate();
          onChatActors = () => { beginAppSessionBoundary()(); };
          const retired = await send({ deviceId: 'host', sessionId }, {
            sender, message: 'Account boundary invalidates the in-flight home check',
          });
          assert.equal(retired.errorCode, 'HOST_NOT_READY', JSON.stringify(retired));
          assert.equal(persisted.length, afterDelivery);
        } finally {
          beforeReceiptValidation = () => {};
          onChatActors = () => {};
          droppedReceiptTarget = undefined;
          homeBotDeviceId = 'host';
          enqueueHandoff = previousEnqueue;
          await input.dispose();
          await db.drizzle.delete(botSessionLinks).where(eq(botSessionLinks.id, 'b2-home-link')).run();
          await db.drizzle.delete(sessions).where(eq(sessions.id, sessionId)).run();
        }
      });

      // Integration: ordinary creation already works over this loopback. The
      // smallest missing case is a real profile hold between SQLite creation
      // and the first enqueue. Check the sender result and both ends of release.
      await t.test('a hold after creation refuses the first message and releases the receipt', async () => {
        const sessionId = randomUUID();
        holdAfterHandoffCreation = sessionId;
        try {
          const result = await send({ deviceId: 'host', sessionId }, {
            sender, message: 'Refused after creation',
            create: async () => ({ permissionMode: 'ask', projectDir: null }),
          });
          assert.equal(result.errorCode, 'CREATED_NOT_DELIVERED', JSON.stringify(result));
          assert.deepEqual(releases.filter(entry => entry.target === sessionId), [
            { target: sessionId, valid: true, held: true },
          ]);
        } finally {
          held = null;
          holdAfterHandoffCreation = undefined;
        }

        const createdRows = await db.drizzle.select().from(sessions).where(eq(sessions.id, sessionId));
        assert.equal(createdRows.length, 1);
        assert.equal(handoffQueue.some(entry => entry.id === sessionId), false);
        const history = await readHistory(sessionId);
        assert.equal(history.ok, true, JSON.stringify(history));
        assert.deepEqual(history.page.items, []);
        // A retained receiver claim would return DELIVERY_UNKNOWN before it
        // revalidates this already-released receipt with the sender.
        assert.equal((await handoff([lastWrite])).result?.errorCode, 'UNSUPPORTED_CAPABILITY');
      });

      // Integration (2026-11-28): `create.baseRef` over the real relay. The opener is shared with
      // Desktop, so this loopback is where the key crosses the wire into the Host's own worktree
      // preparation; the cases above never ask for a worktree. A project whose work branch is not
      // the default one otherwise starts every new task from the default branch. Minimal input: a
      // real repository and one create per outcome; createWorktree only records its request.
      await t.test('creates the task worktree from the requested base and reports what took effect', async () => {
        assert.equal(support.result.ordinaryCreateBaseRef, 1);
        const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-base-')));
        const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], {
          cwd: repo, stdio: 'ignore', env: { ...process.env,
            GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : os.devNull,
            GIT_CONFIG_NOSYSTEM: '1' },
        });
        fs.mkdirSync(path.join(profile, 'created-worktree'), { recursive: true });
        try {
          git('init', '--initial-branch=main');
          git('commit', '--allow-empty', '-m', 'base');
          git('branch', 'release/2.x');
          const sessionId = randomUUID();
          const created = await send({ deviceId: 'host', sessionId }, {
            sender, message: 'Work on the release branch',
            create: async () => ({ permissionMode: 'ask', projectDir: null, workingDir: repo, useWorktree: true, baseRef: 'release/2.x' }),
          });
          assert.equal(created.ok, true, JSON.stringify(created));
          assert.equal(created.wakeKind, 'created');
          assert.equal(worktreeCreates.at(-1).request.sourceBranch, 'release/2.x');
          assert.equal(worktreeCreates.at(-1).request.sessionId, sessionId);
          assert.equal(created.worktreeBaseRef, 'release/2.x');
          assert.equal(created.worktreePath, path.join(profile, 'created-worktree'));
          // null = the Host's own provider; a caller must be able to tell it from "not reported".
          assert.equal(created.agentDeviceId, null);
          const [stored] = await db.drizzle.select().from(sessions).where(eq(sessions.id, sessionId));
          assert.equal(stored.worktreePath, path.join(profile, 'created-worktree'));

          const attempts = worktreeCreates.length;
          for (const create of [
            { useWorktree: true, baseRef: '--upload-pack=evil' },
            { baseRef: 'release/2.x' },
          ]) {
            const refusedId = randomUUID();
            const refused = await send({ deviceId: 'host', sessionId: refusedId }, {
              sender, message: 'Refused base',
              create: async () => ({ permissionMode: 'ask', projectDir: null, workingDir: repo, ...create }),
            });
            assert.equal(refused.errorCode, 'INVALID_ARGS', JSON.stringify(refused));
            assert.equal((await db.drizzle.select().from(sessions).where(eq(sessions.id, refusedId))).length, 0);
          }
          assert.equal(worktreeCreates.length, attempts);
        } finally {
          fs.rmSync(repo, { recursive: true, force: true });
        }
      });

      // This also uses the actual Node queue. The hold case does not reach it;
      // inject one failing boundary at a time after the task row exists.
      await t.test('settles pre-acceptance rejections but retains receipts after uncertain queue writes', async () => {
        let failure;
        let stopping;
        const originalEnqueue = enqueueHandoff;
        const input = createInputQueue({
          hub,
          getMaker: () => ({ getSession: () => undefined }),
          getOwner: getCurrentDbClientSnapshot,
          readSession: async sessionId => {
            const [row] = await db.drizzle.select().from(sessions).where(eq(sessions.id, sessionId)).limit(1);
            if (failure === 'precondition') throw createIpcError('PRECONDITION_FAILED', 'Before admission');
            if (failure === 'cancelled') stopping = input.stop(sessionId);
            if (failure === 'expired') denyNextValidation.add(sessionId);
            return row;
          },
          persistQueueSnapshot: async () => {
            if (failure === 'after acceptance') throw createIpcError('PRECONDITION_FAILED', 'Queue write was not confirmed');
          },
        });
        enqueueHandoff = input.enqueue;
        try {
          for (const boundary of ['precondition', 'cancelled', 'expired', 'after acceptance']) {
            const sessionId = randomUUID();
            failure = boundary;
            const result = await send({ deviceId: 'host', sessionId }, {
              sender, message: 'First message at the queue boundary',
              create: async () => ({ permissionMode: 'ask', projectDir: null }),
            });
            await stopping;
            const uncertain = boundary === 'after acceptance';
            assert.equal(result.errorCode, uncertain ? 'DELIVERY_UNKNOWN' : 'CREATED_NOT_DELIVERED', boundary);
            assert.deepEqual(releases.filter(entry => entry.target === sessionId),
              uncertain ? [] : [{ target: sessionId, valid: true, held: false }], boundary);
            assert.equal(input.projection(sessionId).pendingQueue.length, uncertain ? 1 : 0, boundary);
            assert.equal((await handoff([lastWrite])).result?.errorCode,
              uncertain ? 'DELIVERY_UNKNOWN' : 'UNSUPPORTED_CAPABILITY', boundary);
          }
        } finally {
          failure = undefined;
          enqueueHandoff = originalEnqueue;
          await input.dispose();
        }
      });
    } finally { off(); }
  });
  /*
   * Test value (engineering-conventions §3.2): the real Mobile outbox uses the
   * same loopback Device Link and Host service as other sends. Start with one
   * committed user message whose outbox confirmation is pending. The existing
   * enqueue test can't observe the second record waiting behind it. The Host
   * must confirm the first without re-enqueueing it and persist the second once.
   * The legacy peer sends the original CHANNEL_NOT_ALLOWED over the same wire and offers the
   * historical page route without the newer capability. Exercise the same bounded read that
   * Mobile uses and count its requests along with actual committed SQLite rows.
   * Tier: integration with synthetic engine IO and an in-memory SQLite DB.
   */
  await t.test('confirms an already committed mobile input and sends the next exactly once', async t => {
    const { createDurableOutbox, createDurableOutboxDelivery, readLegacyOutboxHistory,
      invokeWithHistoryViewCapability } = loadMobileOutbox();
    const sessionId = 'outbox-task';
    const channel = 'local-db:messages:around-client-id';
    const view = 'local-db:messages:view';
    sqlite.prepare('INSERT INTO sessions(id, source, status, created_at, updated_at) VALUES (?,?,?,?,?)')
      .run(sessionId, 'desktop', 'active', 1, 1);
    const mobile = clients[0];
    const count = clientId => sqlite.prepare('SELECT count(*) AS n FROM messages WHERE session_id=? AND client_id=?')
      .get(sessionId, clientId).n;
    const rpc = (target, channel, args) => mobile.invoke(target, { channel, args });

    async function followup(target, firstState, { saved = true, suffix = '', cacheCaughtUp = () => true, includeNext = true } = {}) {
      const first = [target, suffix, 'first'].filter(Boolean).join('-');
      const next = [target, suffix, 'next'].filter(Boolean).join('-');
      const commitFirst = () => insertMessage.run(randomUUID(), sessionId, first, 'user', 'first input', 100);
      if (saved) commitFirst();
      const data = new Map();
      const store = createDurableOutbox({
        getAllKeys: async () => [...data.keys()],
        getItem: async key => data.get(key) ?? null,
        setItem: async (key, value) => { data.set(key, value); },
        removeItem: async key => { data.delete(key); },
      });
      const message = (clientId, createdAt) => ({
        version: 1, accountId: 'test-account', deviceId: target, createdAt, state: 'queued', uploads: [],
        item: { sessionId, clientId, text: 'follow-up input', attachmentSlots: [] },
      });
      await store.activate('test-account');
      await store.add({
        ...message(first, 1), state: firstState,
        prepared: { clientId: first, text: 'first input' }, enqueueStarted: true, sendAtMs: 1,
      });
      if (includeNext) await store.add(message(next, 2));
      const calls = [];
      const invoke = async (destination, name, args) => {
        calls.push([destination, name, ...args]);
        const reply = await rpc(destination, name, args);
        if (!reply.ok) throw new DeviceLinkError(reply.error.code, reply.error.message);
        return reply.result;
      };
      const enqueued = [];
      const delivery = createDurableOutboxDelivery({
        store, isCurrent: () => true, canRun: () => true,
        projection: r => invoke(target, 'maker:input:get-projection', [sessionId, { deliveryClientIds: [r.item.clientId] }]),
        prepare: async r => ({ clientId: r.item.clientId, text: r.item.text }),
        enqueue: r => {
          enqueued.push(r.item.clientId);
          return invoke(target, 'maker:input:enqueue', [sessionId, r.prepared, { sendAtMs: r.sendAtMs }]);
        },
        history: async r => (await invoke(target, channel, [sessionId, r.item.clientId, { radius: 1 }]))
          .some(row => row.clientId === r.item.clientId && row.role === 'user'),
        legacyHistory: async r => Boolean(await readLegacyOutboxHistory(r, (device, name, args) =>
          invokeWithHistoryViewCapability(name, async () => ({ capabilities: [] }),
            () => invoke(device, name, args), true))),
        cacheHistory: async r => cacheCaughtUp(r.item.clientId, first),
        bindProjection: () => () => {}, cleanup: async () => {},
        retryable: () => false, describe: error => error.message,
      });
      const run = async () => {
        delivery.wake();
        await delivery.run();
      };
      return { first, next, enqueued, store, run, commitFirst, calls, stop: delivery.stop };
    }

    const legacy = new DeviceLinkClient({
      getWsUrl: () => url, getToken: async () => 'synthetic-legacy-host',
      getHello: () => ({ deviceName: 'legacy-host', platform: 'linux', appVersion: 'test', remoteControlEnabled: true }),
      createWebSocket: (address, headers) => new WebSocket(address, { headers }),
    });
    t.after(() => legacy.stop());
    const legacyRoutes = new Map([
      [view, ([sid, opts]) => service('/api/messages/history-view', { sessionId: sid, opts })],
      ['maker:input:get-projection', ([sid]) => service('/api/input/projection', { sessionId: sid })],
      ['maker:input:enqueue', ([sid, item]) => service('/api/input/enqueue', { sessionId: sid, item })],
    ]);
    legacy.onFrame(async frame => {
      if (frame.kind === 'link-open') {
        legacy.sendLinkAccept(frame.src, frame.id, { appVersion: 'test', allowlistHash: '' });
      } else if (frame.kind === 'invoke') {
        const handle = legacyRoutes.get(frame.payload.channel);
        if (!handle) {
          legacy.sendInvokeResult(frame.src, frame.id,
            { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: "legacy peer does not support this channel" } });
          return;
        }
        try {
          const { body } = await handle(frame.payload.args);
          legacy.sendInvokeResult(frame.src, frame.id, { ok: true, result: body });
        } catch (error) {
          legacy.sendInvokeResult(frame.src, frame.id, { ok: false, error: { code: 'IPC_ERROR', message: error.message } });
        }
      }
    });
    legacy.start();
    await waitFor(() => legacy.getStatus() === 'online');
    const accepted = await mobile.openLink('legacy-host', { controllerName: 'ios', protocolVersion: PROTOCOL_VERSION, appVersion: 'test' });
    assert.equal(accepted.capabilities?.includes(DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1) ?? false, false);

    await t.test('old Host confirms with one page even while local history is catching up', async t => {
      let cacheReady = false;
      const f = await followup('legacy-host', 'confirming', { cacheCaughtUp: (id, head) => id !== head || cacheReady });
      t.after(f.stop);
      await f.run();
      assert.deepEqual(f.store.getSnapshot().map(r => r.state), ['host-owned', 'queued']);
      assert.equal(f.store.getSnapshot()[0].historyConfirmed, true);
      assert.deepEqual(f.calls.filter(([, name]) => name === view), [
        ['legacy-host', view, sessionId, { lazyDetails: true }],
      ]);
      await f.run();
      assert.deepEqual(f.enqueued, [f.next]);
      assert.equal(count(f.first), 1);
      assert.equal(count(f.next), 1);
      assert.equal(f.calls.filter(([, name, , clientId]) => name === channel && clientId === f.first).length, 1);
      cacheReady = true;
      await f.run();
      assert.deepEqual(f.store.getSnapshot(), []);
    });

    await t.test('a legacy miss waits for a read-only recheck before releasing the next input', async t => {
      const f = await followup('legacy-host', 'confirming', { saved: false, suffix: 'recheck' });
      t.after(f.stop);
      await f.run();
      await f.run();
      assert.deepEqual(f.enqueued, []);
      assert.deepEqual(f.store.getSnapshot().map(r => [r.item.clientId, r.state, r.historyConfirmation]), [
        [f.first, 'failed', 'unconfirmed'], [f.next, 'queued', undefined],
      ]);
      const reads = f.calls.filter(([, name]) => name === view);
      assert.equal(reads.length, 1);
      assert.equal(count(f.first), 0);
      assert.equal(count(f.next), 0);

      await f.store.update(f.store.getSnapshot()[0], { historyConfirmation: 'requested' });
      await f.run();
      assert.equal(f.store.getSnapshot()[0].historyConfirmation, 'unconfirmed');
      assert.deepEqual(f.enqueued, []);
      assert.equal(count(f.first), 0);
      assert.equal(count(f.next), 0);

      f.commitFirst();
      await f.store.update(f.store.getSnapshot()[0], { historyConfirmation: 'requested' });
      await f.run();
      assert.deepEqual(f.enqueued, []);
      assert.equal(f.calls.filter(([, name]) => name === view).length, 3);
      assert.deepEqual(f.calls.filter(([, name]) => name === channel)
        .map(([target, , task, clientId]) => [target, task, clientId]),
      Array.from({ length: 3 }, () => ['legacy-host', sessionId, f.first]));
      await f.run();
      assert.deepEqual(f.enqueued, [f.next]);
      assert.equal(count(f.first), 1);
      assert.equal(count(f.next), 1);
    });

    // Integrate the new Host's structured miss with the Mobile ledger. Both
    // branches cross the same real dispatcher and SQLite history read.
    for (const inQueue of [false, true]) {
      await t.test(`rechecks a missing history row ${inQueue ? 'still in' : 'absent from'} the Host queue`, async t => {
        const f = await followup('host', 'failed', { saved: false, suffix: inQueue ? 'pending' : 'missing' });
        t.after(f.stop);
        if (inQueue) outboxPending.push({ clientId: f.first });
        try {
          const miss = await rpc('host', channel, [sessionId, f.first, { radius: 1 }]);
          assert.equal(miss.ok, false);
          assert.equal(miss.error.code, 'NOT_FOUND');
          await f.store.update(f.store.getSnapshot()[0], { historyConfirmation: 'requested' });
          await f.run();
          const firstRecord = f.store.getSnapshot()[0];
          assert.equal(firstRecord.state, 'failed');
          assert.equal(firstRecord.historyConfirmation, inQueue ? 'unconfirmed' : undefined);
          await f.run();
          assert.deepEqual(f.enqueued, []);
          assert.equal(count(f.first), 0);
          assert.equal(count(f.next), 0);
          if (inQueue) return;

          await f.store.update(firstRecord, { state: 'queued' });
          for (let pass = 0; pass < 4; ++pass) await f.run();
          assert.deepEqual(f.enqueued, [f.first, f.next]);
          assert.equal(count(f.first), 1);
          assert.equal(count(f.next), 1);
          assert.deepEqual(f.store.getSnapshot(), []);
        } finally {
          if (inQueue) outboxPending.pop();
        }
      });
    }

    // Integration, cloud status gap 9: the existing pre-seeded ledger cases do
    // not disconnect a controller during delivery. Close only its real socket
    // before enqueue reaches Host or after the DB commit but before the reply.
    // Confirmation by original client ID must settle without a second write.
    await t.test('socket close distinguishes committed and undelivered mobile input', async t => {
      for (const committed of [true, false]) {
        const f = await followup('host', 'failed', {
          saved: false, includeNext: false, cacheCaughtUp: () => false,
          suffix: committed ? 'socket-committed' : 'socket-undelivered',
        });
        t.after(f.stop);
        let writeRequestId;
        const old = sockets.get('ios');
        const closedEvent = once(old, 'close');
        cutOutboxFrame = (id, frame) => {
          if (id === 'ios' && frame.kind === 'invoke') {
            const wrapped = parseTransportPayload(frame.payload);
            const payload = wrapped ? JSON.parse(wrapped.data) : frame.payload;
            if (payload.channel !== 'maker:input:enqueue' || payload.args[1]?.clientId !== f.first) return false;
            writeRequestId = frame.id;
            if (committed) return false;
          } else if (!(committed && id === 'host' && frame.kind === 'invoke-result'
              && frame.dst === 'ios' && writeRequestId && frame.id === writeRequestId)) {
            return false;
          }
          cutOutboxFrame = () => false;
          outboxDisconnectSocket = old;
          old.terminate();
          return true;
        };
        try {
          await assert.rejects(mobile.invoke('host', {
            channel: 'maker:input:enqueue',
            args: [sessionId, { clientId: f.first, text: 'socket recovery fixture' }, { sendAtMs: 1 }],
          }, 450), e => e instanceof DeviceLinkError);
          const [closeCode] = await closedEvent;
          assert.equal(closeCode, 1006);
          assert.equal(count(f.first), Number(committed));
          await waitFor(() => sockets.get('ios') && sockets.get('ios') !== old && mobile.getStatus() === 'online');
          await mobile.openLink('host', { controllerName: 'ios', protocolVersion: PROTOCOL_VERSION,
            appVersion: 'test', capabilities: [CONTROLLER_CAPABILITY_EXACT_MESSAGE_NOT_FOUND_V1] });

          const before = sqlite.prepare('SELECT total_changes() AS count').get().count;
          await f.store.update(f.store.getSnapshot()[0], { historyConfirmation: 'requested' });
          await f.run();
          const exactRead = f.calls.find(([, name]) => name === channel);
          assert.deepEqual(exactRead, ['host', channel, sessionId, f.first, { radius: 1 }]);
          const retained = f.store.getSnapshot().find(row => row.item.clientId === f.first);
          if (committed) assert.ok(!retained || retained.historyConfirmed);
          else assert.equal(retained?.state, 'failed');
          assert.deepEqual(f.enqueued, []);
          assert.equal(sqlite.prepare('SELECT total_changes() AS count').get().count, before);
          assert.equal(count(f.first), Number(committed));
        } finally {
          cutOutboxFrame = () => false;
          outboxDisconnectSocket = undefined;
        }
      }
    });

    // An upgraded Host can repair a phone ledger whose first confirmation already failed.
    const f = await followup('host', 'failed');
    t.after(f.stop);
    for (let pass = 0; pass < 4; ++pass) await f.run();
    const { first, next } = f;
    assert.deepEqual(f.enqueued, [next], 'the confirmed first message must release the next FIFO entry');
    assert.equal(count(first), 1);
    assert.equal(count(next), 1);
    assert.deepEqual(f.store.getSnapshot(), []);
    assert.equal(f.calls.some(([, name]) => name === view), false);

    // The same read works during a profile hold and respects the desktop's
    // exact session/client identity, persisted visibility and content limit.
    held = projectHold;
    try {
      const around = await rpc('host', channel, [sessionId, first, { radius: 0, contentCharLimit: 5 }]);
      assert.equal(around.ok, true, JSON.stringify(around));
      assert.deepEqual(around.result.map(row => [row.clientId, row.content]), [[first, '…nput']]);
      const notFound = async (...args) => {
        const reply = await rpc('host', channel, args);
        assert.equal(reply.ok, false);
        assert.match(reply.error.message, /^\[NOT_FOUND\]/);
      };
      await notFound('task', first);
      await notFound(sessionId, sqlite.prepare('SELECT id FROM messages WHERE client_id=?').get(next).id);
      sqlite.prepare('UPDATE messages SET rewind_at=? WHERE session_id=? AND client_id=?').run(201, sessionId, next);
      await notFound(sessionId, next);
      sqlite.prepare('UPDATE sessions SET cleared_at=? WHERE id=?').run(100, sessionId);
      await notFound(sessionId, first);
    } finally { held = null; }
    assert.equal(count(first), 1, 'confirmation reads do not mutate the stored messages');
    assert.equal(count(next), 1);
  });
  await host.revoke('ios');
  const groupReadsBeforeRevocation = groupReads.length;
  const revokedGroup = await clients[0].invoke('host', { channel: REMOTE_RESOURCE_GET_CHANNEL,
    args: [{ client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: [BOT_GROUP_CHAT_PRIMITIVE] },
      ref: { collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, kind: 'bot-group', id: groupId } }] }).catch(error => ({ ok: false, error }));
  assert.equal(revokedGroup.ok, false);
  assert.equal(groupReads.length, groupReadsBeforeRevocation, 'a revoked controller cannot read the Chat Server through Host');
  const revokedControl = await clients[0].invoke('host', { channel: DL_SESSION_HANDOFF_CHANNEL,
    args: [{ action: 'get-runtime', sessionId: 'task' }] }).catch(error => ({ denied: error }));
  assert.ok(revokedControl.denied || revokedControl.ok === false, 'revoked controllers cannot read v1 runtime');
  await t.test('the revoked controller cannot retry personal Telegram status, offline or discovery', async () => {
    const calls = telegramOfflineCalls;
    for (const request of personalTelegramInvokes()) {
      const reply = await clients[0].invoke('host', request).catch(error => ({ ok: false, error }));
      assert.equal(reply.ok, false, request.channel);
      assert.equal(reply.error.code, 'ACCESS_REVOKED', request.channel);
    }
    assert.equal(telegramOfflineCalls, calls);
  });
  const beforeDiscordRetry = discordWrites;
  const revokedDiscord = await clients[0].invoke('host', discordSettings(discordEditOp,
    { connectionId: discordConnection, access: { channels: [] } })).catch(error => ({ ok: false, error }));
  assert.equal(revokedDiscord.ok, false);
  assert.equal(revokedDiscord.error.code, 'ACCESS_REVOKED');
  assert.equal(discordWrites, beforeDiscordRetry);
  const denied = await clients[0].invoke('host', { channel: 'local-db:sessions:get', args: ['task'] }).catch(error => ({ denied: error }));
  assert.ok(denied.denied || denied.ok === false);
  const neighbor = await clients[1].invoke('host', { channel: 'local-db:sessions:get', args: ['task'] });
  assert.equal(neighbor.ok, true);
  assert.equal(neighbor.result.id, 'task');
  assert.equal(neighbor.result.turnElapsedMs, 252731);
  const forbidden = await clients[2].invoke('host', { channel: 'host:execute-arbitrary', args: [] }).catch(error => ({ denied: error }));
  assert.ok(forbidden.denied || forbidden.ok === false);
  await host.setEnabled(false);
  assert.equal(host.state().status, 'stopped');
  assert.equal(host.state().controllers.length, 0);
  await host.setEnabled(true);
  await waitFor(() => host.state().status === 'online');
  // Production-entry regression: a provisioned Host with an overlong name must still
  // advertise a relay-safe hello and reconnect through the real dispatcher.
  const previousLongName = process.env.CINDY_HOST_DEVICE_NAME;
  process.env.CINDY_HOST_DEVICE_NAME = 'x'.repeat(100);
  try {
    hostHello = undefined;
    await host.setEnabled(false);
    await host.setEnabled(true);
    await waitFor(() => host.state().status === 'online' && typeof hostHello?.deviceName === 'string');
    assert.ok(hostHello.deviceName.length <= 64);
  } finally {
    if (previousLongName === undefined) delete process.env.CINDY_HOST_DEVICE_NAME;
    else process.env.CINDY_HOST_DEVICE_NAME = previousLongName;
  }

  await clients[1].openLink('host', { controllerName: 'android', protocolVersion: PROTOCOL_VERSION, appVersion: 'test' });
  hold = new Promise(resolve => { release = resolve; });
  const pendingWrites = writes + 1;
  const inFlight = clients[1].invoke('host', { channel: 'maker:input:enqueue', args: ['task', { clientId: 'pending', text: 'wait' }] }).catch(() => null);
  await waitFor(() => writes === pendingWrites);
  commitVolatileAppSession('cloud', 'another-test-owner', true);
  await assert.rejects(host.setEnabled(true), /account changed/);
  let stopped = false;
  const stopping = host.stop().then(() => { stopped = true; });
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(stopped, false, 'shutdown must retain storage while an admitted write settles');
  release();
  await stopping;
  clients[1].stop(); await inFlight;
});

// Test value (engineering-conventions §3.2)
// - Production entry and observable result: createHostDeviceLink (the dispatcher the Host starts
//   after sign-in, main.ts startDeviceLink), reached by real DeviceLinkClients through a local
//   relay. A provider-share guest gets the typed ACCESS_REVOKED result on any channel and never
//   reaches the Host service; a same-account controller asking for a file peer or remote desktop
//   gets a typed refusal instead of a session.
// - Rule: release table row 乙 6. The Host never calls setProviderShareAccess, so the first gate of
//   runProviderShareInvoke (dispatch.ts providerShareGuestAccess) is always empty; requestFilePeer and
//   requestRemoteDesktop are not passed, so the dispatcher's unavailable() defaults apply
//   (dispatch.ts:494-496). Passing either port later must be a decision, not an accident.
// - Coverage gap: the test above only drives same-account controllers on the contract channels;
//   nothing ran a share-guest peer or these two platform channels against the Host assembly.
// - Minimal failing input: a share access port that admits the guest, or a requestRemoteDesktop
//   that resolves, in the Host's createInboundDispatch ports.
// - Tier: unit with loopback sockets in-process, as the test above (no relay, no network, no model).
test('Host device-link refuses provider-share guests and the platform features it does not wire', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-remote-refusals-'));
  configureAppDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: 'test-refusal-owner' });
  const hostKey = providerShareHostPeer('share-fixture', 'host');
  const guestKey = providerShareGuestPeer('share-fixture', 'member-fixture', 'guest');
  assert.ok(isProviderSharePeer(guestKey));
  const taskShare = 'task-fixture';
  const taskHostKey = sharedTaskHostPeer(taskShare, 'host');
  const taskGuest = sharedTaskGuestPeer(taskShare, 'member-fixture', 'guest');
  setSharedTaskDispatchHost({
    async refresh() {},
    peerStatus: peer => peer === taskGuest ? 'available' : 'unavailable',
    capturePeer: peer => peer === taskGuest ? {
      author: { sharedTaskId: taskShare, sessionId: 'task', displayName: 'Fixture guest' },
      isCurrent: () => true,
      authorize: () => true,
    } : null,
  });
  const sockets = new Map();
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  const reached = [];
  let chatReads = 0;
  let scopedGroupReads = 0;
  // A valid Shared Task grant must not imply full roster access.
  // list_machines opens a background link with no subscriptions. Keep the
  // fixture's status reader explicit so a guest cannot reach the OS probes.
  let machineReads = 0;
  let telegramCalls = 0;
  let discordCalls = 0;
  const machineStatus = {
    capturedAt: '2026-11-01T00:00:00.000Z',
    cpu: { logicalCores: 8, busyPercent: 2, loadAverage1m: 1 },
    memory: { totalBytes: 256, availableBytes: 128 },
    disk: { freeBytes: 512, totalBytes: 1024 },
    idleSeconds: 25, onBattery: false, runningTasks: 1,
  };
  let host, desktop, guest, hostDeviceInfo;
  const hostPushTargets = [];
  t.after(async () => {
    setSharedTaskDispatchHost(null);
    desktop?.stop(); guest?.stop();
    await host?.stop();
    for (const socket of wss.clients) socket.terminate();
    await new Promise(resolve => wss.close(resolve));
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(profile, { recursive: true, force: true });
  });
  // The relay stamps src (and the share source for scoped frames); the guest belongs to another account.
  wss.on('connection', (socket, request) => {
    const id = /^Bearer synthetic-(host|desktop|guest)$/.exec(request.headers.authorization ?? '')?.[1];
    if (!id) { socket.close(1008); return; }
    sockets.set(id, socket);
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.kind === 'hello') {
        if (id === 'host') hostDeviceInfo = frame.payload.deviceInfo;
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello-ack', payload: {
          serverProtocolVersion: PROTOCOL_VERSION, deviceId: id, userId: `synthetic-${id === 'guest' ? 'other' : 'same'}-user`,
          capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY, SHARED_TASK_RELAY_CAPABILITY],
        } }));
        if (id === 'desktop') sockets.get('host')?.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'presence-changed',
          payload: { deviceId: 'desktop', platform: 'darwin', online: true, remoteControlEnabled: true } }));
      } else if (frame.kind === 'ping') socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
      else if (frame.dst && sockets.get(frame.dst)?.readyState === WebSocket.OPEN) {
        if (id === 'host' && frame.kind === 'push') hostPushTargets.push(frame.dst);
        // Like the relay, author scoped identities from the sender's authenticated identity.
        const source = id === 'guest' ? { role: 'guest', memberId: 'member-fixture' } : { role: 'host' };
        const providerShare = frame.providerShare && { ...frame.providerShare, source };
        const sharedTask = frame.sharedTask && { ...frame.sharedTask, source };
        sockets.get(frame.dst).send(JSON.stringify({ ...frame, src: id,
          ...(providerShare ? { providerShare } : {}), ...(sharedTask ? { sharedTask } : {}) }));
      }
    });
  });
  await once(wss, 'listening');
  const url = `ws://127.0.0.1:${wss.address().port}`;
  host = createHostDeviceLink({ profileDir: profile, worktree: createHostWorktreeLifecycle(profile), version: 'test', sessionInTurn: () => false, getWsUrl: () => url,
    getToken: async () => 'synthetic-host', canRegister: () => true,
    telegram: {
      source: () => ({ getStatus: () => { telegramCalls++; return { kind: 'connected', appId: '123' }; },
        goOffline: async () => { telegramCalls++; }, goOnline: async () => false }),
      listAdoptable: async () => { telegramCalls++; return { bots: [] }; },
    },
    discord: () => { discordCalls++; return null; },
    companionEntry: createHostCompanionEntry({ selfDeviceId: () => 'host', profileHoldGeneration: () => 0,
      profileHeld: () => false, request: async () => { chatReads++; throw new Error('No scoped caller may read Chat Server'); } }),
    groupEntry: captureAccess => createHostGroupEntry({ captureAccess, profileHoldGeneration: () => 0,
      profileHeld: () => false, request: async () => { scopedGroupReads++; throw new Error('No scoped caller may read groups'); } }),
    invoke: async route => { reached.push(route); return { status: 404, body: { message: `unexpected ${route}` } }; },
    readMachineStatus: async () => { machineReads++; return machineStatus; },
    subscribe: () => () => {},
    createRuntimeSession: async () => { throw new Error('Not part of this test'); },
    closeRuntimeSession: async () => { throw new Error('Not part of this test'); },
    disableShareAvailability: async () => { throw new Error('This fixture owns no standby grants'); },
    schedules: { 'maker:schedule:list': async () => { throw new Error('a scoped peer reached schedule CRUD'); } },
  });
  await host.setEnabled(true);
  await waitFor(() => host.state().status === 'online');
  // The directory gets hardware and OS labels from hello, before it requests live status.
  assert.ok(hostDeviceInfo?.osVersion, 'the Host hello must include the OS version');
  if (os.cpus()[0]?.model.trim()) assert.ok(hostDeviceInfo.cpuLabel, 'the Host hello must include the CPU label');
  const client = id => {
    const value = new DeviceLinkClient({ getWsUrl: () => url, getToken: async () => `synthetic-${id}`,
      getHello: () => ({ deviceName: id, platform: 'darwin', appVersion: 'test', remoteControlEnabled: false }),
      createWebSocket: (address, headers) => new WebSocket(address, { headers }),
    });
    value.start();
    return value;
  };
  desktop = client('desktop');
  guest = client('guest');
  await waitFor(() => desktop.getStatus() === 'online' && guest.getStatus() === 'online');
  // Production loopback entry and regression for cindy-machines §3: a desktop
  // opens a regular relay background link and reads a valid status. Without the
  // capability or handler, the directory reports update_required.
  const accepted = await desktop.openLink('host', { controllerName: 'desktop', protocolVersion: PROTOCOL_VERSION,
    appVersion: 'test', capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1, CONTROLLER_CAPABILITY_ORCA_CATALOG_INVALIDATIONS_V1] });
  assert.ok(accepted.capabilities?.includes(DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1));
  assert.ok(accepted.capabilities?.includes(DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1));
  const status = await desktop.invoke('host', { channel: MACHINE_STATUS_CHANNEL, args: [] });
  assert.deepEqual(status, { ok: true, result: machineStatus });
  assert.deepEqual(parseMachineStatus(status.result), machineStatus);
  assert.deepEqual(host.state().controllers, [], 'background probe does not control the computer');

  // The genuine relay invoke path used to report IPC_ERROR when an allowlisted handler was absent.
  // Clients cache only CHANNEL_NOT_ALLOWED as unsupported. Extend the existing loopback fixture
  // with one request per affected capability, including the goal write that must not reach a handler.
  for (const channel of [
    'maker:goal:get-status', 'maker:goal:set',
    'maker:model-context-limit:get',
  ]) {
    const reply = await desktop.invoke('host', { channel, args: [] });
    assert.deepEqual(reply, {
      ok: false,
      error: { code: 'CHANNEL_NOT_ALLOWED', message: `channel '${channel}' not allowed remotely` },
    }, channel);
  }

  const filePeer = await desktop.invoke('host', { channel: FILE_PEER_CHANNEL, args: [{}] });
  assert.deepEqual(filePeer, { ok: false, error: { code: 'IPC_ERROR', message: 'FILE_PEER_UNAVAILABLE' } });
  const remoteDesktop = await desktop.invoke('host', { channel: REMOTE_DESKTOP_CHANNEL, args: [{}] });
  assert.equal(remoteDesktop.ok, false, JSON.stringify(remoteDesktop));
  assert.equal(remoteDesktop.error.code, 'IPC_ERROR');
  assert.match(remoteDesktop.error.message, /^\[NOT_SUPPORTED\] requestRemoteDesktop /);

  for (const channel of [REMOTE_AGENT_CHANNEL, MACHINE_STATUS_CHANNEL, DL_HISTORY_MESSAGES_CHANNEL,
    'local-db:messages:around-client-id', 'local-db:sessions:list', 'maker:schedule:list',
    'model-groups:get', 'model-groups:resolve', SESSION_DELETE_STATUS_CHANNEL, 'host:execute-arbitrary']) {
    const reply = await guest.invoke(hostKey, { channel, args: [] });
    assert.equal(reply.ok, false, `${channel}: ${JSON.stringify(reply)}`);
    assert.equal(reply.error.code, 'ACCESS_REVOKED', `${channel}: ${JSON.stringify(reply)}`);
  }
  // Reach the real dispatcher with relay-authored scopes. A working shared-task
  // link is deliberately not a same-account device-management link.
  await t.test('a provider-scoped peer cannot manage personal Telegram or Discord', async () => {
    for (const request of [...personalTelegramInvokes(), discordSettings(discordStatusOp),
      discordSettings(discordEditOp, { connectionId: discordConnection, access: { channels: [] } })]) {
      const reply = await guest.invoke(hostKey, request);
      assert.equal(reply.ok, false, request.channel);
      assert.equal(reply.error.code, 'ACCESS_REVOKED', request.channel);
    }
  });
  await t.test('an admitted shared-task guest cannot manage personal Telegram or Discord', async () => {
    const link = await guest.openLink(taskHostKey, { controllerName: 'guest', protocolVersion: PROTOCOL_VERSION,
      appVersion: 'test', capabilities: [
        SHARED_TASK_CAPABILITY, DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1, CONTROLLER_CAPABILITY_ORCA_CATALOG_INVALIDATIONS_V1,
      ] });
    assert.ok(link.capabilities?.includes(SHARED_TASK_CAPABILITY));
    const groupView = await guest.invoke(taskHostKey, { channel: 'device-link:subscribe',
      args: [{ topics: [botGroupViewTopic()] }] });
    assert.equal(groupView.ok, false, 'a shared task does not grant interest in the owner’s group list');
    for (const request of [...personalTelegramInvokes(), discordSettings(discordStatusOp),
      discordSettings(discordEditOp, { connectionId: discordConnection, access: { channels: [] } })]) {
      const reply = await guest.invoke(taskHostKey, request);
      assert.equal(reply.ok, false, request.channel);
      assert.match(reply.error.message, /^\[PERMISSION_DENIED\]/, request.channel);
    }
    const deleted = await guest.invoke(taskHostKey, { channel: SESSION_DELETE_STATUS_CHANNEL, args: ['task'] });
    assert.equal(deleted.ok, false);
    assert.match(deleted.error.message, /^\[PERMISSION_DENIED\]/);
  });
  assert.equal(telegramCalls, 0, 'no scoped caller may reach the Telegram reader or writer');
  assert.equal(discordCalls, 0, 'no scoped caller may reach the Discord connection');
  // A normal roster request must be denied on both scoped routes, including when a
  // Shared Task guest has current authority to read that task. Neither may see the manifest.
  const resourceClient = { protocolVersion: 1, primitives: [], locale: 'en' };
  const resourceRef = { collectionId: 'teammates', kind: 'bot', id: 'home-bot' };
  const groupResourceRef = { collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, kind: 'bot-group',
    id: '10000000-0000-4000-8000-000000000001' };
  const statusChannel = 'local-db:sessions:get-many';
  const statusRequest = { projection: 'sidebar-status', ids: ['task'] };
  for (const [channel, request] of [
    [statusChannel, statusRequest],
    [REMOTE_RESOURCE_MANIFEST_CHANNEL, { client: resourceClient }],
    [REMOTE_RESOURCE_LIST_CHANNEL, { client: resourceClient, collectionId: 'teammates' }],
    [REMOTE_RESOURCE_GET_CHANNEL, { client: resourceClient, ref: resourceRef }],
    [REMOTE_RESOURCE_INVOKE_CHANNEL, { client: resourceClient, collectionId: 'teammates', actionId: 'read', resourceRef }],
    [REMOTE_RESOURCE_LIST_CHANNEL, { client: resourceClient, collectionId: BOT_GROUP_REMOTE_COLLECTION_ID }],
    [REMOTE_RESOURCE_GET_CHANNEL, { client: resourceClient, ref: groupResourceRef }],
    [REMOTE_RESOURCE_INVOKE_CHANNEL, { client: resourceClient, collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
      actionId: 'update', resourceRef: groupResourceRef, input: { name: 'Denied' } }],
  ]) {
    const providerGuest = await guest.invoke(hostKey, { channel, args: [request] });
    assert.equal(providerGuest.error?.code, 'ACCESS_REVOKED', channel);
    const taskGuest = await guest.invoke(taskHostKey, { channel, args: [request] });
    assert.equal(taskGuest.ok, false, channel);
    assert.match(taskGuest.error.message, /PERMISSION_DENIED/, channel);
  }
  setSharedTaskDispatchHost(null);
  const unavailable = await guest.invoke(taskHostKey, { channel: statusChannel, args: [statusRequest] });
  assert.equal(unavailable.error?.code, 'NOT_CONNECTED', JSON.stringify(unavailable));
  assert.equal(chatReads, 0, 'scoped requests cannot refresh the companion identity cache');
  assert.equal(scopedGroupReads, 0, 'scoped requests cannot read or write group data');
  assert.equal(machineReads, 1, 'only the same-account machine status request reached the reader');
  assert.deepEqual(reached, [], 'no refused channel may reach the Host service');

  // Host WebSocket loopback: a genuinely admitted shared-task guest and the
  // provider-scoped guest stay outside the group notification's target set.
  let groupPush;
  const stopPushes = desktop.onFrame(frame => {
    if (frame.kind === 'push' && frame.payload?.channel === PROVIDER_GROUP_CHANGED_CHANNEL)
      groupPush = frame.payload;
  });
  try {
    hostPushTargets.length = 0;
    broadcastTap.tapWindowBroadcast(PROVIDER_GROUP_CHANGED_CHANNEL, { providerId: 'private-fixture-id' });
    await waitFor(() => groupPush !== undefined);
    assert.deepEqual(groupPush.payload, {});
    assert.deepEqual(hostPushTargets, ['desktop']);
    assert.deepEqual(host.state().controllers, []);
    const owner = broadcastTap.captureDataOwnerBroadcastScope();
    const endBoundary = beginAppSessionBoundary();
    try {
      broadcastTap.tapWindowBroadcast(PROVIDER_GROUP_CHANGED_CHANNEL, {}, owner.ownerStamp);
      // A bounded real socket checkpoint makes a leaked frame observable.
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(hostPushTargets, ['desktop']);
    } finally { endBoundary(); }
    commitVolatileAppSession('cloud', 'test-catalog-next-owner', true);
    broadcastTap.tapWindowBroadcast(PROVIDER_GROUP_CHANGED_CHANNEL, {}, owner.ownerStamp);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(hostPushTargets, ['desktop']);
  } finally { stopPushes(); }
});

// Test value (engineering-conventions §3.2)
// - Production entry: createHostDeviceLink with a fake machine (temporary home, sshd answering, fixed endpoint): a
//   same-account desktop's device-link:ssh-access:v1 through the loopback relay, and the `cindy-host remote ssh-access` /
//   `ssh-key` commands (deviceLink.sshAccess). Observable: replies, device-link-settings.json, ~/.ssh/authorized_keys.
// - Rule: spec item 4 (only the person's choice is stored; "default" deletes it), the Host wires the same shared target
//   (architecture-invariants §5), coexistence plan A (writes refused while a desktop holds the profile).
// - Coverage gap: the target core tests run without the Host assembly; nothing checked the Host's dispatch port, its
//   settings store binding or the hold.
// - Minimal failing input: `ssh-access-default` leaving sshAccessEnabled in the file; an enrolment accepted while held.
// - Tier: unit with loopback sockets in-process, as the tests above (no real ~/.ssh, no sshd, no network).
test('Host SSH access: same-account enrolment, the remote commands and the profile hold', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-ssh-access-'));
  const home = path.join(profile, 'home');
  configureAppDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: 'test-ssh-owner' });
  const KEY_A = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJfYPtO9L0UmsOJcs+BJ3iMNHFGtQIONiQHLRdZfuvr7';
  const KEY_B = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMaGP9ZBWsUOAER5H5Zf4eYmzMBURk1Zj2heBDSMKSOi';
  const sockets = new Map();
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  let host, desktop, held = null;
  t.after(async () => {
    desktop?.stop();
    await host?.stop();
    for (const socket of wss.clients) socket.terminate();
    await new Promise(resolve => wss.close(resolve));
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(profile, { recursive: true, force: true });
  });
  wss.on('connection', (socket, request) => {
    const id = /^Bearer synthetic-(host|desktop)$/.exec(request.headers.authorization ?? '')?.[1];
    if (!id) { socket.close(1008); return; }
    sockets.set(id, socket);
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.kind === 'hello') {
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello-ack', payload: {
          serverProtocolVersion: PROTOCOL_VERSION, deviceId: id, userId: 'synthetic-same-user', capabilities: [] } }));
        if (id === 'desktop') sockets.get('host')?.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'presence-changed',
          payload: { deviceId: 'desktop', platform: 'darwin', online: true, remoteControlEnabled: true } }));
      } else if (frame.kind === 'ping') socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
      else if (frame.dst && sockets.get(frame.dst)?.readyState === WebSocket.OPEN) {
        sockets.get(frame.dst).send(JSON.stringify({ ...frame, src: id }));
      }
    });
  });
  await once(wss, 'listening');
  const url = `ws://127.0.0.1:${wss.address().port}`;
  host = createHostDeviceLink({ profileDir: profile, worktree: createHostWorktreeLifecycle(profile), version: 'test', sessionInTurn: () => false,
    getWsUrl: () => url, getToken: async () => 'synthetic-host', canRegister: () => true,
    invoke: async route => ({ status: 404, body: { message: `unexpected ${route}` } }),
    subscribe: () => () => {},
    createRuntimeSession: async () => { throw new Error('Not part of this test'); },
    closeRuntimeSession: async () => { throw new Error('Not part of this test'); },
    disableShareAvailability: async () => { throw new Error('This fixture owns no standby grants'); },
    profileHold: () => held,
    deviceDirectory: async () => ['desktop', 'host'],
    sshAccessMachine: {
      platform: 'linux', homeDir: () => home, detectCloudGuest: async () => false, probeSshd: async () => true,
      readEndpointFacts: async () => ({ user: 'tester', port: 22, lanAddresses: [{ kind: 'lan', host: '10.0.0.9' }], mdnsName: null, hostKeys: [KEY_B] }),
      readPublicIpv4: async () => null,
      terminator: { endsKeySessions: true, terminateFingerprints: async () => ({ supported: true, terminated: 0, unmapped: 0 }),
        terminateAll: async () => ({ supported: true, terminated: 0, unmapped: 0 }) },
    },
  });
  await host.setEnabled(true);
  await waitFor(() => host.state().status === 'online');
  desktop = new DeviceLinkClient({ getWsUrl: () => url, getToken: async () => 'synthetic-desktop',
    getHello: () => ({ deviceName: 'desktop', platform: 'darwin', appVersion: 'test', remoteControlEnabled: false }),
    createWebSocket: (address, headers) => new WebSocket(address, { headers }) });
  desktop.start();
  await waitFor(() => desktop.getStatus() === 'online');
  await desktop.openLink('host', { controllerName: 'desktop', protocolVersion: PROTOCOL_VERSION, appVersion: 'test', capabilities: [] });
  const ssh = request => desktop.invoke('host', { channel: SSH_ACCESS_CHANNEL, args: [request] });
  const settingsFile = () => JSON.parse(fs.readFileSync(path.join(profile, 'device-link-settings.json'), 'utf8'));
  const authorizedKeys = () => fs.readFileSync(path.join(home, '.ssh', 'authorized_keys'), 'utf8');

  // Off by default on an ordinary machine: the desktop is told so and cannot enrol.
  const { revision: _revision, ...off } = (await ssh({ action: 'status' })).result;
  assert.deepEqual(off, { version: 1, enabled: false, blocked: null, authorized: false, endpoint: null });
  const enroll = { action: 'enroll', requestId: 'host-test-0001', publicKey: KEY_A };
  assert.match((await ssh(enroll)).error.message, /^\[SSH_ACCESS_DISABLED\]/);

  assert.deepEqual((await host.sshAccess('ssh-access-on', {})).setting, true);
  assert.equal(settingsFile().sshAccessEnabled, true);
  const enrolled = await ssh(enroll);
  assert.deepEqual({ ok: enrolled.ok, authorized: enrolled.result.authorized, endpoint: enrolled.result.endpoint },
    { ok: true, authorized: true, endpoint: { user: 'tester', port: 22, addresses: [{ kind: 'lan', host: '10.0.0.9' }], hostKeys: [KEY_B] } });
  assert.ok(authorizedKeys().includes(`${KEY_A} cindy-device:desktop\n`));
  const added = await host.sshAccess('ssh-key-add', { publicKey: `${KEY_B} me@laptop\n`, label: 'work' });
  assert.equal(added.state.manualKeys[0].label, 'work');
  assert.match(authorizedKeys(), /cindy-manual:work/);
  await assert.rejects(host.sshAccess('ssh-key-remove', { fingerprint: 'not-a-fingerprint' }), /SHA256 fingerprint/);

  // A desktop holding the profile owns the files: the Host refuses changes but still answers status.
  held = 'HOST_PROFILE_IN_USE_BY_DESKTOP: The desktop window is using this profile.';
  assert.match((await ssh({ action: 'withdraw', requestId: 'host-test-0002' })).error.message, /^\[SSH_ACCESS_UNAVAILABLE\]/);
  await assert.rejects(host.sshAccess('ssh-access-off', {}));
  assert.equal((await ssh({ action: 'status' })).result.authorized, true);
  held = null;

  const restored = await host.sshAccess('ssh-access-default', {});
  assert.deepEqual({ setting: restored.setting, customized: restored.customized, enabled: restored.enabled }, { setting: false, customized: false, enabled: false });
  assert.equal('sshAccessEnabled' in settingsFile(), false);
  assert.equal(authorizedKeys(), '');
});

/*
 * Test value (engineering-conventions §3.2)
 * - Production entry: createHostDeviceLink checks, before it creates the shared inbound dispatch, that
 *   every port it passes has a class in HOST_DISPATCH_PORTS_WHILE_HELD and that `unbound` ports are
 *   the ones left undefined (the tests above construct it through that path; a mismatch throws there).
 * - Rule: coexistence plan A (reviewer, 2026-11-17). While a desktop uses this profile each port the
 *   Host hands the dispatcher is read-only, behind the service gate, refused at its entry, or unbound;
 *   the list is pinned here so a port is only added, or moved between classes, by changing this table.
 * - Coverage gap: the service gate test covers /api/* paths only; the dispatcher's own ports
 *   (plugin OAuth, the invoke registry) were not listed anywhere.
 * - Minimal failing input: an extra port in the Host's dispatch ports without a class, or a class
 *   changed in device-link.ts and not here.
 * - Tier: guard (the table compared with the production list; no IO).
 */
const PINNED_DISPATCH_PORTS = {
  read: ['sameAccountCapabilities', 'allowBotGroupViewTopics', 'TASK_TAG_CHANNEL', 'app', 'readDeviceLinkSettings', 'noteControllerAccessAllowed',
    'noteControllerAccessDenied', 'syncRemoteControlAccessGeneration', 'invalidatePluginOauth', 'hasLocalChannel',
    'assertRemoteBotInvocationAllowed', 'projectRemoteSessionResult', 'projectRemoteBotPush', 'hasRemoteBotSessionLookup',
    'setRemoteBotSessionLookup', 'captureSharedTaskPeer', 'captureSharedTaskPush', 'assertSharedTaskInvoke',
    'sharedTaskMetadataTopic', 'sharedTaskAccessFailure', 'MAX_SHARED_TASK_TOPICS', 'refreshSharedTaskPeer',
    'releaseSharedTaskWatchesOnWorkdirChange', 'admitSharedTaskFsWatchTopics', 'setBroadcastTapListener', 'broadcastTap',
    'RECOVERY_CHECKPOINT_MARKER', 'sanitizeBotAuthorizationMetaForRemote', 'projectInteractionDismissedForRemote',
    'projectInteractionRequestForRemote', 'remoteWorkingDirRejectionToIpcError', 'readTelegramRemoteStatus', 'stopFilePeers'],
  'service-gate': ['executeTaskTags', 'dispatchLocalInvoke'],
  'refused-at-entry': ['requestPluginOauth', 'requestFilePeer', 'sshAccessTarget', 'setTelegramRemoteOnline'],
  unbound: ['readUsageWidgetSnapshot', 'configureStandbyGuestCleanup', 'prepareShareAvailability',
    'readZhipuCodingPlanAccountUsage', 'isRemoteProviderInvocationAllowed',
    'readKimiCodingAccountUsage', 'readOpenCodeGoAccountUsage', 'requestTaskMigration',
    'delegatedProviderShareGuestAccess', 'locallyProvenProviderShareDelegation',
    'delegatedProviderShareLeases', 'invalidateProviderShareDelegation',
    'remoteDesktop', 'requestRemoteDesktop', 'remoteCredentialHost', 'fetchLocalMediaToOss', 'transcribeRemoteVoiceInput',
    'adviseAndRecordVoiceInputDictionaryLearning',
    'buildMobileDictionarySnapshot', 'mutateMobileDictionary', 'remoteVoiceCall', 'remoteTerminal'],
};

test('every port the Host passes the inbound dispatch has the class pinned here', () => {
  const pinned = Object.fromEntries(Object.entries(PINNED_DISPATCH_PORTS).flatMap(([kind, names]) => names.map(name => [name, kind])));
  const sorted = value => Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)));
  assert.deepEqual(sorted(HOST_DISPATCH_PORTS_WHILE_HELD), sorted(pinned));
});

// An outage on the main connection must release only its own MCP App views and OAuth callers.
test('keeps compatibility app callers alive when only the Agent-Net connection drops', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-app-routes-'));
  configureAppDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: 'test-app-routes' });
  const sqlite = new Database(':memory:');
  for (const table of [sessions, botSessionLinks, botProfiles]) {
    sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${Object.values(getTableColumns(table)).map(column => `"${column.name}" ${column.getSQLType()}`).join(',')})`);
  }
  sqlite.exec("INSERT INTO sessions(id,title,source,status,created_at,updated_at) VALUES ('session','Fixture','desktop','active',1,1)");
  const db = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
  setCurrentDbClient(db, 'test-app-routes');

  class Wire extends EventEmitter {
    sent = [];
    bufferedAmount = 0;
    send(data) {
      const frame = JSON.parse(data);
      this.sent.push(frame);
      if (frame.kind === 'hello') queueMicrotask(() => this.push({ kind: 'hello-ack', payload: {
        serverProtocolVersion: PROTOCOL_VERSION, deviceId: 'host', userId: 'test-app-routes',
      } }));
    }
    push(frame) { this.emit('message', JSON.stringify({ v: PROTOCOL_VERSION, ...frame })); }
    close(code = 1000) { this.emit('close', code); }
    knowsPeer(peer) { return peer === 'desktop'; }
    supports(peer) { return this.knowsPeer(peer); }
  }
  const wire = () => {
    const socket = new Wire();
    setImmediate(() => socket.emit('open'));
    return socket;
  };
  const { root, bootstrap } = createPrivateNetwork('Test Host network', generateIdentity('root-test'));
  const secrets = new Map();
  const releasedApps = [], releasedAuth = [];
  let primary, compatibility;
  t.mock.method(AgentNetWorkerSocket, 'open', async () => (primary = wire()));
  const host = createHostDeviceLink({
    profileDir: profile, worktree: createHostWorktreeLifecycle(profile), version: 'test', sessionInTurn: () => false, getWsUrl: () => 'ws://127.0.0.1:9',
    getToken: async () => 'synthetic-host', canRegister: () => true,
    invoke: async () => ({ status: 200, body: {} }), subscribe: () => () => {},
    createRuntimeSession: async () => ({}), closeRuntimeSession: async () => {}, disableShareAvailability: async () => {},
    createWebSocket: () => (compatibility = wire()),
    releaseAuthCaller: caller => releasedAuth.push(caller),
    mcpApps: { invoke: async caller => caller, releaseCaller: async caller => { releasedApps.push(caller); } },
    agentNet: {
      base: () => 'https://test-agent-net.invalid', subject: () => 'test-app-routes',
      deviceId: () => 'host', deviceName: () => 'Test Host',
      readSecret: async key => secrets.get(key) ?? null,
      writeSecret: async (key, value) => { secrets.set(key, value); },
      enroll: async (_base, identity) => ({ rootPublicKey: bootstrap.rootPublicKey,
        certificate: issueCertificate(root, { networkId: 'account:test', subject: 'test-app-routes', identity, role: 'member' }) }),
      fetch: async () => new Response(null, { status: 404 }),
      createWebSocket: async () => { throw new Error('No real Agent-Net relay in this test'); },
      workerFile: () => 'fixture-worker.mjs', coreModule: async () => ({}), log: { info() {}, warn() {} },
    },
  });
  t.after(async () => {
    await host.stop();
    clearCurrentDbClient(db); sqlite.close();
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(profile, { recursive: true, force: true });
  });

  await host.setAgentNetEnabled(true);
  await host.setEnabled(true);
  await waitFor(() => host.state().status === 'online' && compatibility?.sent.some(frame => frame.kind === 'hello'));
  for (const [socket, peer] of [[primary, 'desktop'], [compatibility, 'phone']]) {
    socket.push({ kind: 'link-open', src: peer, id: 'link-' + peer,
      payload: { controllerName: peer, protocolVersion: PROTOCOL_VERSION, appVersion: 'test' } });
    await waitFor(() => socket.sent.some(frame => frame.kind === 'link-accept'));
    socket.push({ kind: 'invoke', src: peer, id: 'app-' + peer,
      payload: { channel: 'maker:mcp-apps:v1', args: ['session', {}] } });
    await waitFor(() => socket.sent.some(frame => frame.kind === 'invoke-result'));
    assert.deepEqual(socket.sent.find(frame => frame.kind === 'invoke-result')?.payload, { ok: true, result: 'device:' + peer });
  }
  primary.close(1006);
  assert.deepEqual(releasedApps, ['device:desktop']);
  assert.deepEqual(releasedAuth, ['device:desktop']);

  await host.setEnabled(false);
  assert.deepEqual(releasedApps, ['device:desktop', 'device:phone']);
  assert.deepEqual(releasedAuth, ['device:desktop', 'device:phone']);
});

// §3.2 integration: drive the Host's real dispatch over one simulated relay.
// A backpressured reply must stay in the outbox while its route is known offline.
// Removing either offline notification wiring allows the next full sweep to
// write to that peer. Another controller and the directed relink flush stay live.
for (const offlineSignal of ['presence', 'relay error']) {
  test(`Host outbox skips an offline controller after ${offlineSignal} and flushes it on relink`, async t => {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-offline-outbox-'));
    configureAppDataDir(profile);
    configureHostOwner({ userDataDir: profile, ownerId: 'test-offline-outbox' });
    const sockets = [];
    const attempts = [];
    const released = [];
    class Wire extends EventEmitter {
      sent = [];
      bufferedAmount = 0;
      send(data) {
        const frame = JSON.parse(data);
        if (frame.kind === 'invoke-result') {
          attempts.push(frame.id);
          if ((frame.id === 'waiting-a' || frame.id === 'waiting-b')
            && attempts.filter(id => id === frame.id).length === 1)
            throw new DeviceLinkError('BACKPRESSURE', 'fixture write is full');
        }
        this.sent.push(frame);
        if (frame.kind === 'hello') queueMicrotask(() => this.push({ kind: 'hello-ack',
          payload: { serverProtocolVersion: PROTOCOL_VERSION, deviceId: 'host', userId: 'test-offline-outbox' } }));
      }
      push(frame) { this.emit('message', JSON.stringify({ v: PROTOCOL_VERSION, ...frame })); }
      close(code = 1000) { this.emit('close', code); }
    }
    const host = createHostDeviceLink({
      profileDir: profile, worktree: createHostWorktreeLifecycle(profile), version: 'test',
      getWsUrl: () => 'ws://127.0.0.1:9', getToken: async () => 'synthetic-host', canRegister: () => true,
      invoke: async () => ({ status: 200, body: {} }), subscribe: () => () => {},
      createRuntimeSession: async () => ({}), closeRuntimeSession: async () => {}, disableShareAvailability: async () => {},
      releaseAuthCaller: caller => released.push(caller),
      createWebSocket: () => {
        const socket = new Wire();
        sockets.push(socket);
        setImmediate(() => socket.emit('open'));
        return socket;
      },
    });
    t.after(async () => {
      await host.stop();
      commitVolatileAppSession('signed-out', null, true);
      fs.rmSync(profile, { recursive: true, force: true });
    });

    await host.setEnabled(true);
    await waitFor(() => host.state().status === 'online');
    const [relay] = sockets;
    const open = (src, id) => relay.push({ kind: 'link-open', src, id,
      payload: { controllerName: src, protocolVersion: PROTOCOL_VERSION, appVersion: 'test' } });
    const subscribe = (src, id, topics = ['sessions']) => relay.push({ kind: 'invoke', src, id,
      payload: { channel: 'device-link:subscribe', args: [{ topics }] } });
    const reply = id => relay.sent.find(frame => frame.kind === 'invoke-result' && frame.id === id);
    const settle = () => new Promise(resolve => setImmediate(resolve));
    open('peer-a', 'a-open');
    open('peer-b', 'b-open');
    await waitFor(() => relay.sent.filter(frame => frame.kind === 'link-accept').length === 2);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    subscribe('peer-a', 'a-probe');
    subscribe('peer-a', 'waiting-a');
    await settle();
    assert.equal(reply('a-probe')?.payload.ok, true);
    assert.deepEqual(attempts, ['a-probe', 'waiting-a']);

    if (offlineSignal === 'presence') {
      relay.push({ kind: 'presence-changed', payload: { deviceId: 'peer-a', online: false } });
    } else {
      relay.push({ kind: 'relay-error', id: 'a-probe',
        payload: { dst: 'peer-a', code: 'DEVICE_OFFLINE', message: 'device offline' } });
    }
    t.mock.timers.tick(500);
    await settle();
    assert.equal(attempts.filter(id => id === 'waiting-a').length, 1, 'no blind outbox write while offline');
    assert.deepEqual(released, ['device:peer-a']);
    subscribe('peer-b', 'b-live');
    await settle();
    assert.equal(reply('b-live')?.payload.ok, true);

    open('peer-a', 'a-reopen');
    await settle();
    assert.equal(reply('waiting-a')?.payload.ok, true);
    t.mock.timers.tick(500);
    assert.deepEqual(attempts, ['a-probe', 'waiting-a', 'b-live', 'waiting-a']);
    assert.deepEqual(sockets, [relay]);
    assert.equal(relay.sent.filter(frame => frame.kind === 'link-accept' && frame.dst === 'peer-b').length, 1);

    if (offlineSignal === 'presence') {
      // §3.2: the production presence handler must still clear the controller's
      // platform, App caller, and accepted subscription during an owner boundary.
      // This is distinct from recording a new offline outbox gate for that owner.
      relay.push({ kind: 'presence-changed', payload: { deviceId: 'peer-b', online: true, platform: 'ios' } });
      assert.equal(getControllerPlatform('peer-b'), 'ios');
      subscribe('peer-b', 'waiting-b', ['session:task']);
      await settle();
      assert.equal(attempts.filter(id => id === 'waiting-b').length, 1);
      assert.equal(host.state().controllers.some(controller => controller.deviceId === 'peer-b'), true);
      const endBoundary = beginAppSessionBoundary();
      try {
        relay.push({ kind: 'presence-changed', payload: { deviceId: 'peer-b', online: false } });
        await settle();
        assert.equal(getControllerPlatform('peer-b'), undefined);
        assert.deepEqual(released, ['device:peer-a', 'device:peer-b']);
        assert.equal(host.state().controllers.some(controller => controller.deviceId === 'peer-b'), false);
      } finally {
        endBoundary();
      }
      t.mock.timers.tick(500);
      await settle();
      assert.equal(attempts.filter(id => id === 'waiting-b').length, 2,
        'a pending owner boundary must not record an offline outbox gate');
    }
  });
}

// Unit: the authenticated transport determines who can ask Desktop Main for project
// evidence. Persisted profile fields never select the privileged write adapter.
test('routes project writes by their authenticated caller', async () => {
  const writes = [];
  const service = createHostService({ updateProjectInfo: (...args) => { writes.push(args); return {}; } });
  const input = { create: true, projectKey: 'local:', repositoryUrl: 'https://gitlab.com/team/demo' };
  const envelope = { requestId: 'from-main', input };
  for (const caller of ['web:paired', 'device:phone']) {
    assert.equal((await service('/api/project-info/desktop-set', envelope, { caller })).status, 403);
    assert.equal((await service('/api/project-info/set', input, { caller })).status, 200);
    assert.deepEqual(writes.pop(), [input, { legacyDesktop: false }]);
  }
  const local = { caller: 'local-api:host' };
  await service('/api/project-info/set', input, local);
  assert.deepEqual(writes.pop(), [input, { legacyDesktop: true }]);
  await service('/api/project-info/desktop-set', envelope, local);
  assert.deepEqual(writes.pop(), [input, { desktopRequest: 'from-main' }]);
});

// §3.2 integration: the authenticated CLI control handler bypasses the service
// gate, and its formerly pre-queue-only owner check missed a queued account change.
test('Agent-Net control refuses profile hold and rechecks the owner inside the settings lock', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'host-agent-net-setting-'));
  configureHostOwner({ userDataDir: profile, ownerId: 'first-owner' });
  const file = path.join(profile, 'device-link-settings.json');
  const initial = '{"agentNetEnabled":false,"remoteControlEnabled":false}';
  fs.writeFileSync(file, initial);
  const holdMessage = 'HOST_PROFILE_IN_USE_BY_DESKTOP: The desktop window is using this profile.';
  let held = holdMessage;
  let canRegister = false;
  const host = createHostDeviceLink({
    profileDir: profile, worktree: createHostWorktreeLifecycle(profile), version: 'test', sessionInTurn: () => false, getWsUrl: () => 'ws://127.0.0.1:9',
    getToken: async () => null, canRegister: () => canRegister, profileHold: () => held,
    invoke: async () => ({ status: 200, body: {} }), subscribe: () => () => {},
    createRuntimeSession: async () => ({}), closeRuntimeSession: async () => {}, disableShareAvailability: async () => {},
    agentNet: { base: () => null, subject: () => null, deviceId: () => null },
  });
  const server = createHostServer({ instanceId: 'fixture', token: 'fake-token',
    remoteControl: action => action === 'enable' ? host.setEnabled(true)
      : host.setAgentNetEnabled(action === 'agent-net-on') });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await host.stop();
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(profile, { recursive: true, force: true });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const control = action => fetch(`http://127.0.0.1:${server.address().port}/control/remote`, {
    method: 'POST',
    headers: { authorization: 'Bearer fake-token', 'content-type': 'application/json' },
    body: JSON.stringify({ instanceId: 'fixture', action }),
  });
  // Turning remote control on writes the same settings file through the same bypass (`/control/remote`);
  // before this it skipped the hold. Minimal failure: drop refuseWhileHeld() from setEnabled.
  await t.test('CLI commands that turn something on, or Agent-Net off, refuse a held profile', async () => {
    canRegister = true;
    for (const action of ['enable', 'agent-net-on', 'agent-net-off']) {
      const response = await control(action);
      assert.equal(response.status, 409);
      assert.deepEqual(await response.json(), { error: 'PRECONDITION_FAILED', message: '[PRECONDITION_FAILED] ' + holdMessage });
      assert.equal(fs.readFileSync(file, 'utf8'), initial);
    }
  });
  held = null;
  await t.test('turning remote control on works again once the hold clears', async () => {
    const response = await control('enable');
    assert.equal(response.status, 200);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).remoteControlEnabled, true);
  });
  canRegister = false;
  await t.test('queued switch does not write once the owner changes', async t => {
    const before = fs.readFileSync(file, 'utf8');
    const open = fs.openSync;
    t.mock.method(fs, 'openSync', (target, ...args) => {
      const fd = open(target, ...args);
      if (target === file + '.lock' && args[0] === 'wx')
        configureHostOwner({ userDataDir: profile, ownerId: 'next-owner' });
      return fd;
    });
    await assert.rejects(host.setAgentNetEnabled(false), /Host account changed/);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    assert.equal(fs.existsSync(file + '.lock'), false);
  });
});

// Test value (engineering-conventions §3.2)
// - Production entry and observable result: `cindy-host remote rejoin` reaches createHostDeviceLink `rejoin` through the
//   authenticated `/control/remote` route; the command line prints the `rejoin` result and its hint, and fails unless rejoined.
// - Rule: 2026-11-23, a device removed in Cindy comes back by asking on that device (deviceRejoin.ts; protocol record
//   agent-net-device-removal.md). The control channel turns thrown errors into a bare status, so every outcome is a result.
// - Coverage gap: deviceRejoin.test.ts covers the order with injected ports, not the Host assembly or its hints.
// - Minimal failing input: an older service answering 404, a profile held by the desktop, a service that supports rejoin.
// - Tier: unit with an in-process loopback control server; the Device Link client stays stopped (remote control off).
test('cindy-host remote rejoin reports why it could not rejoin, and asks the official service only when it may', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'host-rejoin-'));
  configureHostOwner({ userDataDir: profile, ownerId: 'rejoin-owner' });
  fs.writeFileSync(path.join(profile, 'device-link-settings.json'), '{"agentNetEnabled":false,"remoteControlEnabled":false}');
  let held = 'HOST_PROFILE_IN_USE_BY_DESKTOP: The desktop window is using this profile.';
  const requests = [];
  let answer = async () => ({ deviceId: 'host', rejoined: true });
  const host = createHostDeviceLink({
    profileDir: profile, worktree: createHostWorktreeLifecycle(profile), version: 'test', getWsUrl: () => 'ws://127.0.0.1:9',
    getToken: async () => null, canRegister: () => true, profileHold: () => held,
    invoke: async () => ({ status: 200, body: {} }), subscribe: () => () => {},
    createRuntimeSession: async () => ({}), closeRuntimeSession: async () => {}, disableShareAvailability: async () => {},
    agentNet: { base: () => null, subject: () => null, deviceId: () => null },
    officialDeviceLinkFetch: async (route, opts) => { requests.push([route, opts]); return answer(); },
  });
  const server = createHostServer({ instanceId: 'fixture', token: 'fake-token', remoteControl: () => host.rejoin() });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await host.stop();
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(profile, { recursive: true, force: true });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const rejoin = async () => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/control/remote`, { method: 'POST',
      headers: { authorization: 'Bearer fake-token', 'content-type': 'application/json' },
      body: JSON.stringify({ instanceId: 'fixture', action: 'rejoin' }) });
    assert.equal(response.status, 200);
    return (await response.json()).rejoin;
  };
  // The desktop window owns this profile: nothing is asked of the service.
  assert.deepEqual(await rejoin(), { result: 'failed', hint: `Could not rejoin: [PRECONDITION_FAILED] ${held}` });
  assert.equal(requests.length, 0);
  held = null;
  // An older service without the endpoint: signing in again is still the way back there.
  answer = async () => { throw new ServerApiError('NOT_FOUND', 404, 'Not Found'); };
  assert.deepEqual(await rejoin(), { result: 'unsupported',
    hint: 'The Cindy service does not support rejoining yet. Sign in again with cindy-host login.' });
  answer = async () => ({ deviceId: 'host', rejoined: true });
  assert.deepEqual(await rejoin(), { result: 'rejoined', agentNet: 'skipped' });
  assert.deepEqual(requests.map(([route, opts]) => [route, opts.method, opts.body]),
    [['/api/device-link/rejoin', 'POST', {}], ['/api/device-link/rejoin', 'POST', {}]]);
});

// Test value (engineering-conventions §3.2)
// - Production entry and observable result: `cindy-host remote agent-net-on` (createHostDeviceLink `setAgentNetEnabled`, with the
//   real shared agentNetNode): whether it asks the official service, rejoins first, and turns Agent-Net on; the `rejoin` result.
// - Rule: 2026-11-26, a device removed from the account must be able to come back by turning Agent-Net on on that device
//   (signing in again restores only Device Link; agent-net-device-removal.md).
// - Coverage gap: the rejoin test above covers `cindy-host remote rejoin` only; turning the switch on never looked at revocation.
// - Minimal failing input: an enrolled Host whose `/directory` answers 401 DEVICE_REVOKED, or missing from the account's Device Link
//   device list, turned on again; offline; never enrolled.
// - Tier: unit, fake official services in process (real certificates), the Device Link client stays stopped.
test('cindy-host remote agent-net-on rejoins a Host removed from the account before turning Agent-Net on', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'host-agent-net-on-'));
  configureHostOwner({ userDataDir: profile, ownerId: 'agent-net-on-owner' });
  // On, so that the first rejoin below enrolls the identity this Host had before it was removed.
  fs.writeFileSync(path.join(profile, 'device-link-settings.json'), '{"agentNetEnabled":true,"remoteControlEnabled":false}');
  const { root, bootstrap } = createPrivateNetwork('Test Host network', generateIdentity('root-agent-net-on'));
  const secrets = new Map(), rejoins = [], enrollments = [];
  let directory = async () => new Response(JSON.stringify({ rootPublicKey: bootstrap.rootPublicKey, devices: [] }), { status: 200 });
  let directoryReads = 0, listed = null;
  const host = createHostDeviceLink({
    profileDir: profile, worktree: createHostWorktreeLifecycle(profile), version: 'test', getWsUrl: () => 'ws://127.0.0.1:9',
    getToken: async () => null, canRegister: () => true, profileHold: () => null,
    invoke: async () => ({ status: 200, body: {} }), subscribe: () => () => {},
    createRuntimeSession: async () => ({}), closeRuntimeSession: async () => {}, disableShareAvailability: async () => {},
    agentNet: {
      base: () => 'https://test-agent-net.invalid', subject: () => 'agent-net-on-owner', deviceId: () => 'host', deviceName: () => 'Test Host',
      readSecret: async key => secrets.get(key) ?? null,
      writeSecret: async (key, value) => { secrets.set(key, value); },
      enroll: async (_base, body) => {
        enrollments.push(body.rejoin === true ? 'rejoin' : 'enroll');
        return { rootPublicKey: bootstrap.rootPublicKey,
          certificate: issueCertificate(root, { networkId: 'account:test', subject: 'agent-net-on-owner', identity: body, role: 'member' }) };
      },
      fetch: async url => { if (String(url).endsWith('/directory')) directoryReads++; return directory(); },
      createWebSocket: async () => { throw new Error('No real Agent-Net relay in this test'); },
      workerFile: () => null, coreModule: async () => { throw new Error('No Agent-Net core in this test'); }, log: { info() {}, warn() {} },
      deviceLinkDeviceIds: async () => listed,
    },
    officialDeviceLinkFetch: async route => { rejoins.push(route); return { deviceId: 'host', rejoined: true }; },
  });
  t.after(async () => {
    await host.stop();
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(profile, { recursive: true, force: true });
  });
  const turnOn = async () => { await host.setAgentNetEnabled(false); const result = await host.setAgentNetEnabled(true); return result.rejoin; };

  // Never enrolled on this account's service: nothing to ask.
  await host.setAgentNetEnabled(false);
  secrets.clear();
  assert.equal(await turnOn(), undefined);
  assert.equal(directoryReads, 0);
  assert.equal((await host.rejoin()).rejoin.agentNet, 'rejoined'); // Enrolls the identity this Host had.
  rejoins.length = 0; enrollments.length = 0;

  // Removed from the account: its certificate is revoked. Turning Agent-Net on brings it back first, then turns it on.
  directory = async () => new Response(JSON.stringify({ error: { code: 'DEVICE_REVOKED' } }), { status: 401 });
  assert.deepEqual(await turnOn(), { result: 'rejoined', agentNet: 'rejoined' });
  assert.deepEqual([rejoins, enrollments], [['/api/device-link/rejoin'], ['rejoin']]);
  assert.equal(host.state().agentNet.enabled, true);

  // Signed in again after a removal: not on the account's device list (every computer refuses it on Agent-Net), even with no
  // stored Agent-Net secret yet: turning Agent-Net on still forces Agent-Net rejoin (never 'skipped').
  directory = async () => new Response(JSON.stringify({ rootPublicKey: bootstrap.rootPublicKey, devices: [] }), { status: 200 });
  rejoins.length = 0; enrollments.length = 0; listed = ['desktop']; secrets.clear();
  assert.deepEqual(await turnOn(), { result: 'rejoined', agentNet: 'rejoined' });
  assert.deepEqual([rejoins, enrollments], [['/api/device-link/rejoin'], ['rejoin']]);
  listed = ['desktop', 'host'];

  // Offline, or not removed: turned on as before, without asking anyone to rejoin.
  for (const answer of [async () => { throw new TypeError('fetch failed'); },
    async () => new Response(JSON.stringify({ rootPublicKey: bootstrap.rootPublicKey, devices: [] }), { status: 200 })]) {
    directory = answer;
    assert.equal(await turnOn(), undefined);
    assert.equal(host.state().agentNet.enabled, true);
  }
  assert.deepEqual([rejoins, enrollments], [['/api/device-link/rejoin'], ['rejoin']]);
});

// Test value (engineering-conventions §3.2)
// - Production entry and observable result: Node Host's shared `parseAgentNetUdpPort` (`CINDY_AGENT_NET_UDP_PORT`) and
//   `getOfficialAgentNetPeerBase` helpers run without Electron, validate 1..65535 (warning and falling back to ephemeral on
//   invalid input), and map official CN <-> Global bases while returning null for self-hosted/custom URLs.
// - Rule: architecture-invariants §5 (shared core tested under Host runtime); dual-region STUN privacy boundary.
// - Coverage gap: desktop Vitest tests run under desktop's toolchain; Host's Node runner verifies zero-Electron import and env parsing.
// - Minimal failing input: valid port '41641', '0'/empty, invalid '70000'/'abc', and official vs self-hosted URLs.
// - Tier: unit, pure functions in Node Host runner.
test('Node Host parses CINDY_AGENT_NET_UDP_PORT and pairs only official Agent-Net regions', () => {
  const warnings = [];
  const log = { warn: msg => warnings.push(msg) };
  assert.equal(parseAgentNetUdpPort(undefined, log), undefined);
  assert.equal(parseAgentNetUdpPort('', log), undefined);
  assert.equal(parseAgentNetUdpPort('0', log), undefined);
  assert.equal(parseAgentNetUdpPort('1', log), 1);
  assert.equal(parseAgentNetUdpPort(' 41641 ', log), 41641);
  assert.equal(parseAgentNetUdpPort('65535', log), 65535);
  assert.equal(warnings.length, 0);

  for (const invalid of ['-1', '65536', '70000', '41641.5', 'abc', '41641px']) {
    assert.equal(parseAgentNetUdpPort(invalid, log), undefined);
  }
  assert.equal(warnings.length, 6);

  assert.equal(getOfficialAgentNetPeerBase('https://agent-net.cindy.com.cn'), 'https://agent-net.cindy.app');
  assert.equal(getOfficialAgentNetPeerBase('https://agent-net.cindy.app/'), 'https://agent-net.cindy.com.cn');
  assert.equal(getOfficialAgentNetPeerBase('https://self-hosted.example.test'), null);
  assert.equal(getOfficialAgentNetPeerBase('http://127.0.0.1:8787'), null);
});

test('Host device-link pushes session activity, turn-ended patches, and serves history view-intent and work-details', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-status-history-'));
  configureAppDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: 'test-status-history-owner' });
  commitVolatileAppSession('cloud', 'test-status-history-owner', true);
  const sqlite = new Database(':memory:');
  for (const table of [sessions, messages, taskTags, sessionTaskTags, orcaWorkers, orcaTeams, botSessionLinks, botProfiles, recentWorkdirs, projectAliases]) {
    sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${Object.values(getTableColumns(table)).map(column => `"${column.name}" ${column.getSQLType()}`).join(',')})`);
  }
  sqlite.exec(`
    INSERT INTO sessions(id, source, title, working_dir, agent_kind, status, created_at, updated_at, active_turn_started_at)
    VALUES ('task-1', 'desktop', 'Status Task', '/repo', 'cc', 'active', 1000, 1000, 1000);
    INSERT INTO messages(id, client_id, session_id, role, content, tool_use_id, created_at) VALUES
      ('m-user', 'c-user', 'task-1', 'user', '"run check"', NULL, 1000),
      ('m-tool-use', 'c-tu', 'task-1', 'tool_use', '{"toolUseId":"tu-1","toolName":"Read","input":{"file_path":"/repo/a.ts"}}', 'tu-1', 1100),
      ('m-tool-res', 'c-tr', 'task-1', 'tool_result', '{"toolUseId":"tu-1","summary":"ok","fullText":"const a = 1;"}', 'tu-1', 1200),
      ('m-reply', 'c-reply', 'task-1', 'assistant', '"done"', NULL, 1300),
      ('m-err', 'c-err', 'task-1', 'error', '{"message":"boom","sdkError":"rate_limit"}', NULL, 1400);
  `);
  const db = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
  setCurrentDbClient(db, 'test-status-history-owner');
  const reader = createHostHistoryReader({ running: () => false, live: () => [] });
  setHistoryWorkPageReader((sid, onShape) => reader.page(sid, undefined, true, { workLines: true, onShape }));
  const hub = createEventHub();
  setOnSessionTurnEndedPersisted(
    (sessionId, patch, capturedScope) => {
      if (capturedScope && !broadcastTap.isDataOwnerBroadcastScopeCurrent(capturedScope)) return;
      hub.publish({ type: 'session_changed', sessionId, patch });
    },
    broadcastTap.captureDataOwnerBroadcastScope,
  );

  const sockets = new Map();
  const platforms = new Map();
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  let host;
  const clients = [];
  t.after(async () => {
    clients.forEach(c => c.stop());
    await host?.stop();
    setOnSessionTurnEndedPersisted(null);
    setHistoryWorkPageReader(null);
    for (const s of wss.clients) s.terminate();
    await new Promise(resolve => wss.close(resolve));
    clearCurrentDbClient(db);
    sqlite.close();
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(profile, { recursive: true, force: true });
  });

  wss.on('connection', (socket, request) => {
    const match = /^Bearer synthetic-(host|ctrl-1|ctrl-2)$/.exec(request.headers.authorization ?? '');
    if (!match) { socket.close(1008); return; }
    const id = match[1];
    sockets.set(id, socket);
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.kind === 'hello') {
        platforms.set(id, frame.payload.platform);
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello-ack', payload: {
          serverProtocolVersion: PROTOCOL_VERSION, deviceId: id, userId: 'synthetic-user', capabilities: [],
        } }));
        for (const [peer, target] of sockets) for (const [deviceId, platform] of platforms) {
          if (peer !== deviceId && target.readyState === WebSocket.OPEN) {
            target.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'presence-changed', payload: { deviceId, platform, online: true, remoteControlEnabled: true } }));
          }
        }
      } else if (frame.kind === 'ping') {
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
      } else if (frame.dst && sockets.get(frame.dst)?.readyState === WebSocket.OPEN) {
        sockets.get(frame.dst).send(JSON.stringify({ ...frame, src: id }));
      }
    });
    socket.once('close', () => { if (sockets.get(id) === socket) sockets.delete(id); });
  });
  await once(wss, 'listening');
  const url = `ws://127.0.0.1:${wss.address().port}`;

  const service = createHostService({
    getSession: async id => {
      const [row] = await db.drizzle.select().from(sessions).where(eq(sessions.id, id)).limit(1);
      return row ? { id: row.id, title: row.title, status: row.status, workingDir: row.workingDir } : null;
    },
    historyView: (id, before, opts) => readHostHistoryView(reader, id, before, opts),
    workDetails: (id, ref, after) => readHostWorkDetails(reader, id, ref, after),
    listRunningSessions: options => {
      const rows = [
        { sessionId: 'task-1', agentKind: 'claude-code', workDir: '/repo', capabilities: {}, isTurnRunning: false },
        { sessionId: 'task-idle', agentKind: 'claude-code', workDir: '/repo', capabilities: {}, isTurnRunning: false },
      ];
      return options?.summary === true && options?.snapshotVersion === 2
        ? { format: 'active-sessions-v2', sessions: rows }
        : rows;
    },
    clearSessionAttention: async (id, intent) => {
      await host.acknowledgeSessionRead(id, intent);
      return { ok: true };
    },
    ackInterrupted: async id => { await ackSessionTurnEndedDurable(String(id)); return { ok: true }; },
    dismissError: (id, cid) => dismissHostErrorMessage(
      id,
      cid,
      message => {
        hub.publish({ type: 'message_created', sessionId: message.sessionId, messageId: message.id, message });
      },
      async (sid, clientId) => {
        if (sid === 'task-1' && clientId === 'c-deferred-err') {
          await new Promise(resolve => setTimeout(resolve, 20));
          await db.drizzle.insert(messages).values({
            id: 'm-deferred-err', clientId: 'c-deferred-err', sessionId: 'task-1', role: 'error',
            content: JSON.stringify({ message: 'overflow', sdkError: 'context_length' }), createdAt: 1500,
          }).run();
        }
      },
    ),
  });
  host = createHostDeviceLink({
    profileDir: profile,
    worktree: createHostWorktreeLifecycle(profile),
    version: 'test',
    getWsUrl: () => url,
    getToken: async () => 'synthetic-host',
    canRegister: () => true,
    invoke: service,
    subscribe: hub.subscribe,
    publish: hub.publish,
    createWebSocket: (u, headers) => new WebSocket(u, { headers }),
  });
  await host.setEnabled(true);
  await waitFor(() => host.state().status === 'online');

  // An attached Desktop consumes this same turn over SSE while the two controllers use Device Link.
  const attached = [];
  const server = createHostServer({ instanceId: 'fixture', token: 'synthetic-stream', events: hub, service });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let connected = false;
  const stop = startHostEventBridge({
    baseUrl: `http://127.0.0.1:${server.address().port}`, token: 'synthetic-stream',
    onConnectionState: state => { connected = state.status === 'connected'; },
    broadcast() {},
    onPluginPush(channel, payload) {
      if (channel === 'agent-island:session-snapshots') attached.push(payload);
    },
  });
  t.after(async () => {
    stop();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  await waitFor(() => connected);

  const mkClient = id => {
    const c = new DeviceLinkClient({
      getWsUrl: () => url,
      getToken: async () => `synthetic-${id}`,
      getHello: () => ({ platform: 'darwin', deviceName: id, appVersion: 'test', remoteControlEnabled: false, busy: false, capabilities: [] }),
      createWebSocket: (u, headers) => new WebSocket(u, { headers }),
    });
    clients.push(c);
    return c;
  };
  const c1 = mkClient('ctrl-1');
  const c2 = mkClient('ctrl-2');
  const c1Pushes = [];
  const c2Pushes = [];
  const off1 = c1.onFrame(frame => {
    if (frame.kind === 'push' && frame.src === 'host') c1Pushes.push({ ch: frame.payload.channel, payload: frame.payload.payload });
  });
  const off2 = c2.onFrame(frame => {
    if (frame.kind === 'push' && frame.src === 'host') c2Pushes.push({ ch: frame.payload.channel, payload: frame.payload.payload });
  });
  t.after(() => { off1(); off2(); });

  c1.start();
  await waitFor(() => c1.getStatus() === 'online');
  await c1.openLink('host', { controllerName: 'Mac 1', protocolVersion: PROTOCOL_VERSION, appVersion: 'test' });
  assert.equal((await c1.invoke('host', { channel: 'device-link:subscribe', args: [{ topics: ['sessions', 'session:task-1'] }] })).ok, true);

  hub.publish({ sessionId: 'task-1', event: { type: 'status', data: { isRunning: true } } });
  await waitFor(() => c1Pushes.some(p => p.ch === SESSION_ACTIVITY_CHANNEL && p.payload?.sessionId === 'task-1' && p.payload?.phase === 'running'));

  hub.publish({
    type: 'interaction_request',
    sessionId: 'task-1',
    request: { kind: 'permission', requestId: 'perm-1', toolName: 'Bash', input: { command: 'pwd' } },
  });
  await waitFor(() => c1Pushes.some(p => p.ch === SESSION_ACTIVITY_CHANNEL && p.payload?.phase === 'needs-interaction' && p.payload?.interactionKind === 'permission'));

  hub.publish({ type: 'interaction_dismissed', sessionId: 'task-1', requestId: 'perm-1', reason: 'resolved' });
  hub.publish({ sessionId: 'task-1', event: { type: 'done', data: {} } });
  await waitFor(() => c1Pushes.some(p => p.ch === SESSION_ACTIVITY_CHANNEL && p.payload?.phase === 'completed' && p.payload?.attention === true));

  markSessionTurnEnded('task-1', 2000);
  await drainSessionActiveTurnWrites('task-1');
  await waitFor(() => c1Pushes.some(p => p.ch === 'local-db:sessions:patched' && p.payload?.sessionId === 'task-1' && p.payload?.patch?.lastTurnEndedAt === 2000));

  c2.start();
  await waitFor(() => c2.getStatus() === 'online');
  await c2.openLink('host', { controllerName: 'Mac 2', protocolVersion: PROTOCOL_VERSION, appVersion: 'test' });
  assert.equal((await c2.invoke('host', { channel: 'device-link:subscribe', args: [{ topics: ['sessions'] }] })).ok, true);
  await waitFor(() => c2Pushes.some(p => p.ch === SESSION_ACTIVITY_CHANNEL && p.payload?.sessionId === 'task-1' && p.payload?.phase === 'completed' && p.payload?.attention === true));

  const fg = await c2.invoke('host', { channel: TASK_ACTIVITY_SNAPSHOT, args: [] });
  assert.equal(fg.ok, true, JSON.stringify(fg));
  assert.equal(fg.result.schemaVersion, 1);
  assert.equal(fg.result.unreadCount, 1);

  const active = await c2.invoke('host', { channel: 'maker:list-active', args: [{ summary: true, snapshotVersion: 2 }] });
  assert.equal(active.ok, true, JSON.stringify(active));
  assert.equal(active.result.format, 'active-sessions-v2');
  const activeMap = new Map(active.result.sessions.map(s => [s.sessionId, s]));
  assert.equal(activeMap.get('task-1')?.activityPhase, 'completed');
  assert.equal(activeMap.get('task-1')?.activityAttention, true);
  assert.equal(activeMap.get('task-idle')?.activityPhase, 'idle');
  assert.equal(activeMap.get('task-idle')?.activityAttention, false);

  await waitFor(() => attached.at(-1)?.some(item => item.sessionId === 'task-1' && item.phase === 'completed' && item.attention));
  const cleared = await c1.invoke('host', { channel: 'notification:clear-session-attention', args: ['task-1', 'explicit'] });
  assert.equal(cleared.ok, true, JSON.stringify(cleared));
  await waitFor(() => c1Pushes.some(p => p.ch === SESSION_ACTIVITY_CHANNEL && p.payload?.sessionId === 'task-1' && p.payload?.attention === false));

  await waitFor(() => !attached.at(-1).some(item => item.sessionId === 'task-1' && item.attention));

  // An HTTP acknowledgement from another attached client clears this Desktop's unread state too.
  hub.publish({ sessionId: 'task-1', event: { type: 'status', data: { isRunning: true } } });
  hub.publish({ sessionId: 'task-1', event: { type: 'done', data: {} } });
  await waitFor(() => attached.at(-1)?.some(item => item.sessionId === 'task-1' && item.attention));
  const clearResponse = await fetch(`http://127.0.0.1:${server.address().port}/api/notifications/clear-session-attention`, {
    method: 'POST', headers: { authorization: 'Bearer synthetic-stream', 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: 'task-1', intent: 'explicit' }),
  });
  assert.equal(clearResponse.status, 200);
  await waitFor(() => !attached.at(-1).some(item => item.sessionId === 'task-1' && item.attention));

  const view = await c1.invoke('host', { channel: 'local-db:messages:view', args: ['task-1', { lazyDetails: true, workLines: true }] });
  assert.equal(view.ok, true, JSON.stringify(view));
  const workItem = view.result.items.find(item => item.type === 'work');
  assert.ok(workItem, JSON.stringify(view.result.items));

  const intentOk = await c1.invoke('host', { channel: 'local-db:messages:view-intent', args: ['task-1', [{ key: workItem.key }]] });
  assert.equal(intentOk.ok, true, JSON.stringify(intentOk));
  const intentBad = await c1.invoke('host', { channel: 'local-db:messages:view-intent', args: ['task-1', 'not-an-array'] });
  assert.equal(intentBad.ok, false);
  assert.match(intentBad.error?.message ?? '', /INVALID_PARAMS/);

  const legacyView = await c1.invoke('host', { channel: 'local-db:messages:view', args: ['task-1', {}] });
  assert.equal(legacyView.ok, true, JSON.stringify(legacyView));
  assert.ok(legacyView.result.items.some(item => item.type === 'work'));

  const workRef = {
    key: workItem.key,
    firstMessageId: workItem.summary.firstMessageId,
    lastMessageId: workItem.summary.lastMessageId,
    ...(workItem.summary.firstStoredMessageId ? { firstStoredMessageId: workItem.summary.firstStoredMessageId } : {}),
    ...(workItem.summary.lastStoredMessageId ? { lastStoredMessageId: workItem.summary.lastStoredMessageId } : {}),
  };
  const details = await c1.invoke('host', { channel: 'local-db:messages:work-details', args: ['task-1', workRef, {}] });
  assert.equal(details.ok, true, JSON.stringify(details));
  assert.deepEqual(details.result.messages.map(m => m.id), ['m-tool-use', 'm-tool-res']);

  const beforeAckCount = c1Pushes.length;
  const ack = await c1.invoke('host', { channel: 'local-db:sessions:ack-interrupted', args: ['task-1'] });
  assert.equal(ack.ok, true, JSON.stringify(ack));
  await waitFor(() => c1Pushes.slice(beforeAckCount).some(p => p.ch === 'local-db:sessions:patched' && p.payload?.sessionId === 'task-1' && typeof p.payload?.patch?.lastTurnEndedAt === 'number'));

  const dismissed = await c1.invoke('host', { channel: 'local-db:messages:dismiss-error', args: ['task-1', 'c-err'] });
  assert.equal(dismissed.ok, true, JSON.stringify(dismissed));
  const dismissedContent = typeof dismissed.result.content === 'string' ? JSON.parse(dismissed.result.content) : dismissed.result.content;
  assert.equal(dismissedContent.dismissed, true);
  assert.equal(dismissedContent.sdkError, 'rate_limit');
  await waitFor(() => c1Pushes.some(p => p.ch === 'local-db:messages:created' && p.payload?.message?.clientId === 'c-err'));

  const deferredDismiss = await c1.invoke('host', { channel: 'local-db:messages:dismiss-error', args: ['task-1', 'c-deferred-err'] });
  assert.equal(deferredDismiss.ok, true, JSON.stringify(deferredDismiss));
  const deferredContent = typeof deferredDismiss.result.content === 'string' ? JSON.parse(deferredDismiss.result.content) : deferredDismiss.result.content;
  assert.equal(deferredContent.dismissed, true);

  const dismissMissing = await c1.invoke('host', { channel: 'local-db:messages:dismiss-error', args: ['task-1', 'c-reply'] });
  assert.equal(dismissMissing.ok, false);
  assert.match(dismissMissing.error?.message ?? '', /NOT_FOUND/);
});

// Regression (R6-B #2): Node Host `stop()` must snapshot active remote-agent controllers
// before unbinding `remoteAgentHandler`, so even when 64 idle controllers registered earlier,
// an active executing remote-agent controller still receives `link-close('shutdown')`.
// Tier: unit with loopback WebSocket relay in-process.
test('Host stop() prioritizes active executing remote-agent controller for shutdown notice over 64 idle peers', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-shutdown-priority-'));
  configureAppDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: 'test-shutdown-priority-owner' });
  const sockets = new Map();
  const shutdownTargets = [];
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  let host;
  let activeClient;
  t.after(async () => {
    activeClient?.stop();
    await host?.stop().catch(() => {});
    wss.close();
    fs.rmSync(profile, { recursive: true, force: true });
  });
  wss.on('connection', (socket, req) => {
    const id = req.headers.authorization?.replace('Bearer synthetic-', '');
    sockets.set(id, socket);
    socket.on('close', () => { if (sockets.get(id) === socket) sockets.delete(id); });
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.kind === 'hello') {
        socket.send(JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'hello-ack',
          payload: {
            serverProtocolVersion: PROTOCOL_VERSION,
            deviceId: id,
            userId: 'synthetic-same-user',
            capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY, SHARED_TASK_RELAY_CAPABILITY],
          },
        }));
      } else if (frame.kind === 'ping') {
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
      } else if (frame.kind === 'link-close' && id === 'host' && frame.payload?.reason === 'shutdown') {
        shutdownTargets.push(frame.dst);
        if (frame.dst && sockets.get(frame.dst)?.readyState === WebSocket.OPEN) {
          sockets.get(frame.dst).send(JSON.stringify({ ...frame, src: id }));
        }
      } else if (frame.dst && sockets.get(frame.dst)?.readyState === WebSocket.OPEN) {
        sockets.get(frame.dst).send(JSON.stringify({ ...frame, src: id }));
      }
    });
  });
  await once(wss, 'listening');
  const url = `ws://127.0.0.1:${wss.address().port}`;
  host = createHostDeviceLink({
    profileDir: profile,
    worktree: createHostWorktreeLifecycle(profile),
    version: 'test',
    sessionInTurn: () => false,
    getWsUrl: () => url,
    getToken: async () => 'synthetic-host',
    canRegister: () => true,
    invoke: async () => ({ status: 404, body: {} }),
    subscribe: () => () => {},
    createRuntimeSession: async () => { throw new Error('unused'); },
    closeRuntimeSession: async () => {},
    remoteAgentPluginEngines: {
      isOffered: () => true,
      getMaker: () => ({
        startHostedAgentSession: async (_kind, options) => ({
          id: options.sessionId || 'hosted-session-1',
          model: 'fixture-model',
          onEvent: () => () => {},
          send: async () => {},
          abort: async () => {},
          close: async () => {},
        }),
      }),
    },
  });
  await host.setEnabled(true);
  await waitFor(() => host.state().status === 'online');

  // Register 64 idle controllers first via real `link-open` frames over the loopback relay.
  const hostSocket = sockets.get('host');
  assert.ok(hostSocket);
  for (let i = 0; i < 64; i += 1) {
    hostSocket.send(JSON.stringify({
      v: PROTOCOL_VERSION,
      kind: 'link-open',
      id: `link-idle-${i}`,
      src: `idle-${i}`,
      dst: 'host',
      payload: { controllerName: `idle-${i}`, protocolVersion: PROTOCOL_VERSION, appVersion: 'test' },
    }));
  }
  await waitFor(() => host.state().controllers.length >= 64);

  // Connect the 65th controller and open an active executing remote-agent run.
  activeClient = new DeviceLinkClient({
    getWsUrl: () => url,
    getToken: async () => 'synthetic-active-ctrl',
    getHello: () => ({ deviceName: 'active-ctrl', platform: 'darwin', appVersion: 'test', remoteControlEnabled: false }),
    createWebSocket: (address, headers) => new WebSocket(address, { headers }),
  });
  activeClient.start();
  await waitFor(() => activeClient.getStatus() === 'online');
  await activeClient.openLink('host', { controllerName: 'active-ctrl', protocolVersion: PROTOCOL_VERSION, appVersion: 'test' });
  const opened = await activeClient.invoke('host', {
    channel: REMOTE_AGENT_CHANNEL,
    args: [{
      op: 'open',
      runId: randomUUID(),
      agentKind: 'acp',
      payload: {
        json: {
          sessionId: 'sess-shutdown-1',
          virtualWorkspace: true,
          workspace: {
            workingDir: profile,
            platform: process.platform,
          },
          options: {
            providerId: 'plugin-engine-1',
            model: 'fixture-model',
            permissionMode: 'ask',
            workingDir: profile,
          },
        },
      },
    }],
  });
  assert.equal(opened.ok, true, JSON.stringify(opened));

  await host.stop();
  assert.ok(
    shutdownTargets.includes('active-ctrl'),
    `expected active-ctrl in shutdown targets (got ${shutdownTargets.length} targets, first 3: ${shutdownTargets.slice(0, 3).join(',')})`,
  );
});

// Regression (PR #15380): Node Host must sync online same-account desktop peers' WOL profiles
// when coming online so it persists their MAC/subnet profile on disk and can act as a LAN proxy.
// Tier: unit with loopback WebSocket relay in-process.
test('Host syncs online peer WOL profile on connect and persists it to profileDir registry', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-wol-sync-'));
  configureAppDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: 'test-wol-sync-owner' });
  const sockets = new Map();
  let profileRequested = false;
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  let host;
  t.after(async () => {
    await host?.stop().catch(() => {});
    wss.close();
    fs.rmSync(profile, { recursive: true, force: true });
  });
  wss.on('connection', (socket, req) => {
    const id = req.headers.authorization?.replace('Bearer synthetic-', '');
    sockets.set(id, socket);
    socket.on('close', () => { if (sockets.get(id) === socket) sockets.delete(id); });
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.kind === 'hello') {
        socket.send(JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'hello-ack',
          payload: {
            serverProtocolVersion: PROTOCOL_VERSION,
            deviceId: id,
            userId: 'synthetic-same-user',
            capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1],
          },
        }));
      } else if (frame.kind === 'ping') {
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
      } else if (frame.kind === 'link-open' && frame.dst === 'peer-pc') {
        socket.send(JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'link-accept',
          id: frame.id,
          src: 'peer-pc',
          dst: id,
          payload: { accepted: true, protocolVersion: PROTOCOL_VERSION, appVersion: 'test' },
        }));
      } else if (frame.kind === 'invoke' && frame.dst === 'peer-pc' && frame.payload?.channel === WOL_WAKE_CHANNEL) {
        if (frame.payload?.args?.[0]?.op === 'profile') {
          profileRequested = true;
          socket.send(JSON.stringify({
            v: PROTOCOL_VERSION,
            kind: 'invoke-result',
            id: frame.id,
            src: 'peer-pc',
            dst: id,
            payload: {
              ok: true,
              result: {
                version: 1,
                interfaces: [
                  { mac: 'A4:83:E7:12:34:56', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
                ],
                remotePowerEnabled: false,
              },
            },
          }));
        }
      }
    });
  });
  await once(wss, 'listening');
  const url = `ws://127.0.0.1:${wss.address().port}`;
  host = createHostDeviceLink({
    profileDir: profile,
    worktree: createHostWorktreeLifecycle(profile),
    version: 'test',
    sessionInTurn: () => false,
    getWsUrl: () => url,
    getToken: async () => 'synthetic-host',
    canRegister: () => true,
    listAccountDeviceViews: async () => ({
      devices: [
        { deviceId: 'host', name: 'Host', platform: 'linux', online: true, remoteControlEnabled: true },
        { deviceId: 'peer-pc', name: 'Peer PC', platform: 'win32', online: true, remoteControlEnabled: true },
      ],
    }),
    invoke: async () => ({ status: 404, body: {} }),
    subscribe: () => () => {},
    createRuntimeSession: async () => { throw new Error('unused'); },
    closeRuntimeSession: async () => {},
  });
  await host.setEnabled(true);
  await waitFor(() => host.state().status === 'online');
  const registryPath = path.join(profile, 'device-link-wol-registry.json');
  await waitFor(() => profileRequested && fs.existsSync(registryPath));
  const saved = fs.readFileSync(registryPath, 'utf8');
  assert.ok(saved.includes('peer-pc'), 'expected peer-pc to be persisted in Host WOL registry');
  assert.ok(saved.includes('A4:83:E7:12:34:56'), 'expected peer-pc MAC profile to be persisted');
  await host.stop();
});

// Regression (PR #15380): Node Host must scope wolTrustedProxyDeviceIdsByAccount per ownerId
// so switching accounts on the same machine denies previously trusted proxy deviceIds by default.
// Tier: unit with loopback WebSocket relay in-process.
test('Host scopes trusted WOL proxy grants by ownerId so switching accounts denies same proxy deviceId', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-wol-account-scope-'));
  configureAppDataDir(profile);
  const trustedByAccount = updateTrustedWolProxyMapForAccount(undefined, 'wol-owner-a', 'proxy-pc', true);
  fs.writeFileSync(
    path.join(profile, 'device-link-settings.json'),
    JSON.stringify({ remoteControlEnabled: true, wolTrustedProxyDeviceIdsByAccount: trustedByAccount }, null, 2),
  );

  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  let host;
  let hostSocket = null;
  const invokeResults = new Map();
  t.after(async () => {
    await host?.stop().catch(() => {});
    wss.close();
    fs.rmSync(profile, { recursive: true, force: true });
  });
  wss.on('connection', (socket, req) => {
    const id = req.headers.authorization?.replace('Bearer synthetic-', '');
    hostSocket = socket;
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.kind === 'hello') {
        socket.send(JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'hello-ack',
          payload: {
            serverProtocolVersion: PROTOCOL_VERSION,
            deviceId: id,
            userId: 'synthetic-same-user',
            capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1],
          },
        }));
      } else if (frame.kind === 'ping') {
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
      } else if (frame.kind === 'invoke-result' && frame.id) {
        invokeResults.set(frame.id, frame.payload);
      }
    });
  });
  await once(wss, 'listening');
  const url = `ws://127.0.0.1:${wss.address().port}`;

  const invokeProfileFromProxy = async (ownerId, reqId) => {
    configureHostOwner({ userDataDir: profile, ownerId });
    hostSocket = null;
    host = createHostDeviceLink({
      profileDir: profile,
      worktree: createHostWorktreeLifecycle(profile),
      version: 'test',
      sessionInTurn: () => false,
      getWsUrl: () => url,
      getToken: async () => 'synthetic-host',
      canRegister: () => true,
      listAccountDeviceViews: async () => ({
        devices: [
          { deviceId: 'host', name: 'Host', platform: 'linux', online: true, remoteControlEnabled: true },
          { deviceId: 'proxy-pc', name: 'Proxy PC', platform: 'darwin', online: true, remoteControlEnabled: true },
        ],
      }),
      invoke: async () => ({ status: 404, body: {} }),
      subscribe: () => () => {},
      createRuntimeSession: async () => { throw new Error('unused'); },
      closeRuntimeSession: async () => {},
    });
    await host.setEnabled(true);
    await waitFor(() => host.state().status === 'online' && hostSocket !== null);
    hostSocket.send(JSON.stringify({
      v: PROTOCOL_VERSION,
      kind: 'link-open',
      id: `open-${reqId}`,
      src: 'proxy-pc',
      dst: 'host',
      payload: { protocolVersion: PROTOCOL_VERSION, appVersion: 'test', platform: 'darwin' },
    }));
    hostSocket.send(JSON.stringify({
      v: PROTOCOL_VERSION,
      kind: 'invoke',
      id: reqId,
      src: 'proxy-pc',
      dst: 'host',
      payload: { channel: WOL_WAKE_CHANNEL, args: [{ op: 'profile' }] },
    }));
    await waitFor(() => invokeResults.has(reqId));
    const payload = invokeResults.get(reqId);
    await host.stop();
    host = undefined;
    return payload;
  };

  // Owner A explicitly trusted proxy-pc -> op: 'profile' succeeds.
  const ownerAResult = await invokeProfileFromProxy('wol-owner-a', 'req-owner-a');
  assert.equal(ownerAResult.ok, true, `expected Owner A profile request to succeed, got: ${JSON.stringify(ownerAResult)}`);
  assert.equal(ownerAResult.result?.version, 1);

  // Switching to Owner B with the exact same settings file -> proxy-pc must be denied by default.
  const ownerBResult = await invokeProfileFromProxy('wol-owner-b', 'req-owner-b');
  assert.equal(ownerBResult.ok, false, 'expected Owner B to deny proxy-pc by default');
  assert.match(String(ownerBResult.error?.message ?? ownerBResult.error?.code ?? ''), /WOL_PROFILE_FORBIDDEN/);
});

// Regression (PR #15380): Node Host onPresenceChanged must immediately purge a peer's WOL
// profile on authenticated online-disabled presence (`online: true, remoteControlEnabled: false`)
// even before the next directory refresh, while preserving cached profiles on normal offline presence.
// Tier: unit with loopback WebSocket relay in-process.
test('Host onPresenceChanged purges WOL profile on authenticated online-disabled presence and retains normal offline peer', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-wol-presence-'));
  configureAppDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: 'test-wol-presence-owner' });
  let hostSocket = null;
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  let host;
  t.after(async () => {
    await host?.stop().catch(() => {});
    wss.close();
    fs.rmSync(profile, { recursive: true, force: true });
  });
  wss.on('connection', (socket, req) => {
    const id = req.headers.authorization?.replace('Bearer synthetic-', '');
    hostSocket = socket;
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.kind === 'hello') {
        socket.send(JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'hello-ack',
          payload: {
            serverProtocolVersion: PROTOCOL_VERSION,
            deviceId: id,
            userId: 'synthetic-same-user',
            capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1],
          },
        }));
      } else if (frame.kind === 'ping') {
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
      } else if (frame.kind === 'link-open' && (frame.dst === 'peer-disabled' || frame.dst === 'peer-normal')) {
        socket.send(JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'link-accept',
          id: frame.id,
          src: frame.dst,
          dst: id,
          payload: { accepted: true, protocolVersion: PROTOCOL_VERSION, appVersion: 'test' },
        }));
      } else if (frame.kind === 'invoke' && frame.payload?.channel === WOL_WAKE_CHANNEL && frame.payload?.args?.[0]?.op === 'profile') {
        const mac = frame.dst === 'peer-disabled' ? 'A4:83:E7:12:34:56' : 'A4:83:E7:12:34:57';
        socket.send(JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'invoke-result',
          id: frame.id,
          src: frame.dst,
          dst: id,
          payload: {
            ok: true,
            result: {
              version: 1,
              interfaces: [
                { mac, broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
              ],
              remotePowerEnabled: false,
            },
          },
        }));
      }
    });
  });
  await once(wss, 'listening');
  const url = `ws://127.0.0.1:${wss.address().port}`;
  host = createHostDeviceLink({
    profileDir: profile,
    worktree: createHostWorktreeLifecycle(profile),
    version: 'test',
    sessionInTurn: () => false,
    getWsUrl: () => url,
    getToken: async () => 'synthetic-host',
    canRegister: () => true,
    listAccountDeviceViews: async () => ({
      devices: [
        { deviceId: 'host', name: 'Host', platform: 'linux', online: true, remoteControlEnabled: true },
        { deviceId: 'peer-disabled', name: 'Peer Disabled', platform: 'win32', online: true, remoteControlEnabled: true },
        { deviceId: 'peer-normal', name: 'Peer Normal', platform: 'win32', online: true, remoteControlEnabled: true },
      ],
    }),
    invoke: async () => ({ status: 404, body: {} }),
    subscribe: () => () => {},
    createRuntimeSession: async () => { throw new Error('unused'); },
    closeRuntimeSession: async () => {},
  });
  await host.setEnabled(true);
  await waitFor(() => host.state().status === 'online' && hostSocket !== null);
  const registryPath = path.join(profile, 'device-link-wol-registry.json');
  await waitFor(() => {
    if (!fs.existsSync(registryPath)) return false;
    const raw = fs.readFileSync(registryPath, 'utf8');
    return raw.includes('peer-disabled') && raw.includes('peer-normal');
  });

  // Deliver authenticated online-disabled presence for peer-disabled, then normal offline for both.
  hostSocket.send(JSON.stringify({
    v: PROTOCOL_VERSION,
    kind: 'presence-changed',
    payload: { deviceId: 'peer-disabled', online: true, remoteControlEnabled: false, platform: 'win32' },
  }));
  hostSocket.send(JSON.stringify({
    v: PROTOCOL_VERSION,
    kind: 'presence-changed',
    payload: { deviceId: 'peer-disabled', online: false, platform: 'win32' },
  }));
  hostSocket.send(JSON.stringify({
    v: PROTOCOL_VERSION,
    kind: 'presence-changed',
    payload: { deviceId: 'peer-normal', online: false, platform: 'win32' },
  }));

  await waitFor(() => {
    const raw = fs.readFileSync(registryPath, 'utf8');
    return !raw.includes('peer-disabled') && raw.includes('peer-normal');
  });
  const afterPresence = fs.readFileSync(registryPath, 'utf8');
  assert.ok(!afterPresence.includes('peer-disabled'), 'expected peer-disabled WOL profile to be purged immediately on online-disabled presence');
  assert.ok(afterPresence.includes('peer-normal'), 'expected peer-normal WOL profile to be retained on normal offline presence');
  await host.stop();
});

// Regression (PR #15380): Node Host WOL sync must NOT prune absent devices when
// `listAccountDeviceViews()` returns `partial: true`.
// Tier: unit with loopback WebSocket relay in-process.
test('Host preserves cached WOL profiles when listAccountDeviceViews returns a partial directory', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-wol-partial-'));
  configureAppDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: 'test-wol-partial-owner' });
  let hostSocket = null;
  let partialMode = false;
  let peerOtherSyncCount = 0;
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  let host;
  t.after(async () => {
    await host?.stop().catch(() => {});
    wss.close();
    fs.rmSync(profile, { recursive: true, force: true });
  });
  wss.on('connection', (socket, req) => {
    const id = req.headers.authorization?.replace('Bearer synthetic-', '');
    hostSocket = socket;
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.kind === 'hello') {
        socket.send(JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'hello-ack',
          payload: {
            serverProtocolVersion: PROTOCOL_VERSION,
            deviceId: id,
            userId: 'synthetic-same-user',
            capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1],
          },
        }));
      } else if (frame.kind === 'ping') {
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
      } else if (frame.kind === 'link-open' && (frame.dst === 'peer-missing' || frame.dst === 'peer-other')) {
        socket.send(JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'link-accept',
          id: frame.id,
          src: frame.dst,
          dst: id,
          payload: { accepted: true, protocolVersion: PROTOCOL_VERSION, appVersion: 'test' },
        }));
      } else if (frame.kind === 'invoke' && frame.payload?.channel === WOL_WAKE_CHANNEL && frame.payload?.args?.[0]?.op === 'profile') {
        if (frame.dst === 'peer-other') peerOtherSyncCount += 1;
        const mac = frame.dst === 'peer-missing' ? 'A4:83:E7:12:34:56' : 'A4:83:E7:12:34:58';
        socket.send(JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'invoke-result',
          id: frame.id,
          src: frame.dst,
          dst: id,
          payload: {
            ok: true,
            result: {
              version: 1,
              interfaces: [
                { mac, broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
              ],
              remotePowerEnabled: false,
            },
          },
        }));
      }
    });
  });
  await once(wss, 'listening');
  const url = `ws://127.0.0.1:${wss.address().port}`;
  host = createHostDeviceLink({
    profileDir: profile,
    worktree: createHostWorktreeLifecycle(profile),
    version: 'test',
    sessionInTurn: () => false,
    getWsUrl: () => url,
    getToken: async () => 'synthetic-host',
    canRegister: () => true,
    listAccountDeviceViews: async () => partialMode
      ? {
          partial: true,
          devices: [
            { deviceId: 'host', name: 'Host', platform: 'linux', online: true, remoteControlEnabled: true },
            { deviceId: 'peer-other', name: 'Peer Other', platform: 'win32', online: true, remoteControlEnabled: true },
          ],
        }
      : {
          devices: [
            { deviceId: 'host', name: 'Host', platform: 'linux', online: true, remoteControlEnabled: true },
            { deviceId: 'peer-missing', name: 'Peer Missing', platform: 'win32', online: true, remoteControlEnabled: true },
          ],
        },
    invoke: async () => ({ status: 404, body: {} }),
    subscribe: () => () => {},
    createRuntimeSession: async () => { throw new Error('unused'); },
    closeRuntimeSession: async () => {},
  });
  await host.setEnabled(true);
  await waitFor(() => host.state().status === 'online' && hostSocket !== null);
  const registryPath = path.join(profile, 'device-link-wol-registry.json');
  await waitFor(() => fs.existsSync(registryPath) && fs.readFileSync(registryPath, 'utf8').includes('peer-missing'));

  // Switch directory to partial: true (omitting peer-missing, introducing peer-other) and trigger sync via presence.
  partialMode = true;
  hostSocket.send(JSON.stringify({
    v: PROTOCOL_VERSION,
    kind: 'presence-changed',
    payload: { deviceId: 'peer-other', online: true, remoteControlEnabled: true, platform: 'win32' },
  }));
  await waitFor(() => peerOtherSyncCount >= 1 && fs.readFileSync(registryPath, 'utf8').includes('peer-other'));
  const saved = fs.readFileSync(registryPath, 'utf8');
  assert.ok(saved.includes('peer-missing'), 'expected partial directory to preserve cached peer-missing WOL profile');
  assert.ok(saved.includes('peer-other'), 'expected newly synced peer-other WOL profile to be persisted');
  await host.stop();
});

// Regression (PR #15380): Node Host directory refresh must NOT be swallowed by a hung first-time
// profile sync — an authoritative empty directory read while the first profile request is still
// pending must immediately purge persisted profiles and block the late profile reply from writing.
// Tier: unit with loopback WebSocket relay in-process.
test('Host reads fresh authoritative empty directory while first-time WOL profile sync is hung and blocks late write-back', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-wol-hung-'));
  configureAppDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: 'test-wol-hung-owner' });
  let hostSocket = null;
  let dirMode = 'existing';
  let dirReadCount = 0;
  let hungProfileFrame = null;
  let pongCount = 0;
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  let host;
  t.after(async () => {
    await host?.stop().catch(() => {});
    wss.close();
    fs.rmSync(profile, { recursive: true, force: true });
  });
  wss.on('connection', (socket, req) => {
    const id = req.headers.authorization?.replace('Bearer synthetic-', '');
    hostSocket = socket;
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.kind === 'hello') {
        socket.send(JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'hello-ack',
          payload: {
            serverProtocolVersion: PROTOCOL_VERSION,
            deviceId: id,
            userId: 'synthetic-same-user',
            capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1],
          },
        }));
      } else if (frame.kind === 'ping') {
        pongCount += 1;
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
      } else if (frame.kind === 'link-open' && (frame.dst === 'peer-existing' || frame.dst === 'peer-hung')) {
        socket.send(JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'link-accept',
          id: frame.id,
          src: frame.dst,
          dst: id,
          payload: { accepted: true, protocolVersion: PROTOCOL_VERSION, appVersion: 'test' },
        }));
      } else if (frame.kind === 'invoke' && frame.payload?.channel === WOL_WAKE_CHANNEL && frame.payload?.args?.[0]?.op === 'profile') {
        if (frame.dst === 'peer-hung') {
          // Hold the first-time profile response open until after the authoritative empty directory refresh runs.
          hungProfileFrame = { id: frame.id, src: frame.dst, dst: id, socket };
          return;
        }
        socket.send(JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'invoke-result',
          id: frame.id,
          src: frame.dst,
          dst: id,
          payload: {
            ok: true,
            result: {
              version: 1,
              interfaces: [
                { mac: 'A4:83:E7:12:34:56', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
              ],
              remotePowerEnabled: false,
            },
          },
        }));
      }
    });
  });
  await once(wss, 'listening');
  const url = `ws://127.0.0.1:${wss.address().port}`;
  host = createHostDeviceLink({
    profileDir: profile,
    worktree: createHostWorktreeLifecycle(profile),
    version: 'test',
    sessionInTurn: () => false,
    getWsUrl: () => url,
    getToken: async () => 'synthetic-host',
    canRegister: () => true,
    listAccountDeviceViews: async () => {
      dirReadCount += 1;
      if (dirMode === 'existing') {
        return {
          devices: [
            { deviceId: 'host', name: 'Host', platform: 'linux', online: true, remoteControlEnabled: true },
            { deviceId: 'peer-existing', name: 'Peer Existing', platform: 'win32', online: true, remoteControlEnabled: true },
          ],
        };
      }
      if (dirMode === 'with-hung') {
        return {
          devices: [
            { deviceId: 'host', name: 'Host', platform: 'linux', online: true, remoteControlEnabled: true },
            { deviceId: 'peer-existing', name: 'Peer Existing', platform: 'win32', online: true, remoteControlEnabled: true },
            { deviceId: 'peer-hung', name: 'Peer Hung', platform: 'win32', online: true, remoteControlEnabled: true },
          ],
        };
      }
      return { devices: [] };
    },
    invoke: async () => ({ status: 404, body: {} }),
    subscribe: () => () => {},
    createRuntimeSession: async () => { throw new Error('unused'); },
    closeRuntimeSession: async () => {},
  });
  await host.setEnabled(true);
  await waitFor(() => host.state().status === 'online' && hostSocket !== null);
  const registryPath = path.join(profile, 'device-link-wol-registry.json');
  await waitFor(() => fs.existsSync(registryPath) && fs.readFileSync(registryPath, 'utf8').includes('peer-existing'));

  // Trigger first-time sync for peer-hung and hold its profile reply pending.
  dirMode = 'with-hung';
  hostSocket.send(JSON.stringify({
    v: PROTOCOL_VERSION,
    kind: 'presence-changed',
    payload: { deviceId: 'peer-hung', online: true, remoteControlEnabled: true, platform: 'win32' },
  }));
  await waitFor(() => hungProfileFrame !== null);
  const readsBeforeEmpty = dirReadCount;

  // While peer-hung's first-time profile is still pending, switch directory to authoritative empty
  // and trigger a second syncHostWolPeers() via a new online presence event.
  dirMode = 'empty';
  hostSocket.send(JSON.stringify({
    v: PROTOCOL_VERSION,
    kind: 'presence-changed',
    payload: { deviceId: 'peer-trigger', online: true, remoteControlEnabled: true, platform: 'win32' },
  }));
  await waitFor(() => dirReadCount > readsBeforeEmpty && !fs.readFileSync(registryPath, 'utf8').includes('peer-existing'));

  // Now release peer-hung's late profile reply; it MUST NOT be written to disk.
  hungProfileFrame.socket.send(JSON.stringify({
    v: PROTOCOL_VERSION,
    kind: 'invoke-result',
    id: hungProfileFrame.id,
    src: hungProfileFrame.src,
    dst: hungProfileFrame.dst,
    payload: {
      ok: true,
      result: {
        version: 1,
        interfaces: [
          { mac: 'A4:83:E7:12:34:99', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
        ],
        remotePowerEnabled: false,
      },
    },
  }));
  // Flush inbound processing by verifying a subsequent presence event is processed cleanly.
  const readsAfterRelease = dirReadCount;
  hostSocket.send(JSON.stringify({
    v: PROTOCOL_VERSION,
    kind: 'presence-changed',
    payload: { deviceId: 'peer-flush', online: true, remoteControlEnabled: true, platform: 'win32' },
  }));
  await waitFor(() => dirReadCount > readsAfterRelease);
  const finalSaved = fs.readFileSync(registryPath, 'utf8');
  assert.ok(!finalSaved.includes('peer-existing'), 'expected peer-existing to remain purged after authoritative empty directory');
  assert.ok(!finalSaved.includes('peer-hung'), 'expected late first-time profile reply for peer-hung to be discarded');
  assert.ok(pongCount >= 0);
  await host.stop();
});

// Regression (PR #15380): a first-time WOL profile sync started from a partial official directory
// (`partial: true`, `directoryScope: 'official'`, `pruneAuthoritative: false`) MUST bind its
// in-flight registration and generation check to `'official'`, so if a subsequent complete official
// directory removes that device before the profile reply arrives, the stale reply is discarded and
// never written as an untagged profile.
// Tier: unit with loopback WebSocket relay in-process.
test('Host discards late WOL profile reply started from a partial official directory after complete official directory removes the peer', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-wol-partial-removed-'));
  configureAppDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: 'test-wol-partial-removed-owner' });
  let hostSocket = null;
  let dirMode = 'partial-with-peer';
  let dirReadCount = 0;
  let pendingProfileFrame = null;
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  let host;
  t.after(async () => {
    await host?.stop().catch(() => {});
    wss.close();
    fs.rmSync(profile, { recursive: true, force: true });
  });
  wss.on('connection', (socket, req) => {
    const id = req.headers.authorization?.replace('Bearer synthetic-', '');
    hostSocket = socket;
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.kind === 'hello') {
        socket.send(JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'hello-ack',
          payload: {
            serverProtocolVersion: PROTOCOL_VERSION,
            deviceId: id,
            userId: 'synthetic-same-user',
            capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1],
          },
        }));
      } else if (frame.kind === 'link-open' && frame.dst === 'peer-partial-removed') {
        socket.send(JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'link-accept',
          id: frame.id,
          src: frame.dst,
          dst: id,
          payload: { accepted: true, protocolVersion: PROTOCOL_VERSION, appVersion: 'test' },
        }));
      } else if (frame.kind === 'invoke' && frame.payload?.channel === WOL_WAKE_CHANNEL && frame.payload?.args?.[0]?.op === 'profile') {
        if (frame.dst === 'peer-partial-removed' && !pendingProfileFrame) {
          pendingProfileFrame = { socket, id: frame.id, src: frame.dst, dst: id };
        }
      }
    });
  });
  await once(wss, 'listening');
  const url = `ws://127.0.0.1:${wss.address().port}`;
  host = createHostDeviceLink({
    profileDir: profile,
    worktree: createHostWorktreeLifecycle(profile),
    version: 'test',
    sessionInTurn: () => false,
    getWsUrl: () => url,
    getToken: async () => 'synthetic-host',
    canRegister: () => true,
    listAccountDeviceViews: async () => {
      dirReadCount += 1;
      if (dirMode === 'partial-with-peer') {
        return {
          partial: true,
          devices: [
            { deviceId: 'host', name: 'Host', platform: 'linux', online: true, remoteControlEnabled: true },
            { deviceId: 'peer-partial-removed', name: 'Peer Partial', platform: 'win32', online: true, remoteControlEnabled: true },
          ],
        };
      }
      return {
        devices: [
          { deviceId: 'host', name: 'Host', platform: 'linux', online: true, remoteControlEnabled: true },
        ],
      };
    },
    invoke: async () => ({ status: 404, body: {} }),
    subscribe: () => () => {},
    createRuntimeSession: async () => { throw new Error('unused'); },
    closeRuntimeSession: async () => {},
  });
  await host.setEnabled(true);
  await waitFor(() => host.state().status === 'online' && hostSocket !== null);
  await waitFor(() => pendingProfileFrame !== null);

  // While peer-partial-removed's profile sync (started from partial: true official directory) is in flight,
  // a complete official directory refresh omits peer-partial-removed.
  const readsBeforeRemoval = dirReadCount;
  dirMode = 'official-removed';
  hostSocket.send(JSON.stringify({
    v: PROTOCOL_VERSION,
    kind: 'presence-changed',
    payload: { deviceId: 'peer-trigger', online: true, remoteControlEnabled: true, platform: 'win32' },
  }));
  await waitFor(() => dirReadCount > readsBeforeRemoval);

  // Late profile reply for peer-partial-removed arrives; it MUST NOT be written to disk.
  pendingProfileFrame.socket.send(JSON.stringify({
    v: PROTOCOL_VERSION,
    kind: 'invoke-result',
    id: pendingProfileFrame.id,
    src: pendingProfileFrame.src,
    dst: pendingProfileFrame.dst,
    payload: {
      ok: true,
      result: {
        version: 1,
        interfaces: [
          { mac: 'A4:83:E7:55:66:77', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
        ],
        remotePowerEnabled: false,
      },
    },
  }));
  const readsAfterReply = dirReadCount;
  hostSocket.send(JSON.stringify({
    v: PROTOCOL_VERSION,
    kind: 'presence-changed',
    payload: { deviceId: 'peer-flush', online: true, remoteControlEnabled: true, platform: 'win32' },
  }));
  await waitFor(() => dirReadCount > readsAfterReply);

  const registryPath = path.join(profile, 'device-link-wol-registry.json');
  const saved = fs.existsSync(registryPath) ? fs.readFileSync(registryPath, 'utf8') : '';
  assert.ok(
    !saved.includes('peer-partial-removed'),
    'expected late profile reply from partial official directory to be discarded after complete official directory removal',
  );
  await host.stop();
});

/*
 * Test value (engineering-conventions §3.2)
 * - Basis: PR #15382 review — when the independent Remote Daemon takes over before Host's embedded DeviceLinkClient
 *   completes its first handshake, Host must authorize local `device:<daemonSelfDeviceId>:<dir>` workdirs in both
 *   upload and download directions using the daemon's selfDeviceId, while still failing closed when device or account
 *   identity is unknown or disconnected.
 * - Production entry: createHostDeviceLink + setDaemonEdgeStatus + setDelegatedToDaemon + dispatchDaemonBusinessInvoke.
 * - Coverage gap: prior Host transfer tests only ran via the embedded client (where client.getSelfDeviceId() was set).
 * - Minimal failing input: delegating to daemon before embedded handshake and invoking RESUMABLE_FILE_TRANSFER_CHANNEL
 *   for a workdir authorized only under `device:<daemonSelfDeviceId>:<dir>` previously failed with FILE_TRANSFER_DENIED.
 * - Tier: integration (real createHostDeviceLink, in-memory SQLite DB, temp profile/workdir, no external network).
 */
test('host resumable file transfer authorizes local device workdirs bidirectionally when daemon takes over before embedded handshake and fails closed on unknown identity', async t => {
  const prevDb = getCurrentDbClientSnapshot();
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-daemon-transfer-')));
  const profile = path.join(root, 'profile');
  const authorizedDir = path.join(root, 'daemon-authorized-project');
  const otherDeviceDir = path.join(root, 'other-device-project');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(authorizedDir, { recursive: true });
  fs.mkdirSync(otherDeviceDir, { recursive: true });

  configureAppDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: 'daemon-transfer-owner' });

  const sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      working_dir TEXT,
      project_dir TEXT,
      remote_host_id TEXT,
      agent_device_id TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      extra_dirs TEXT,
      writable_dirs TEXT
    );
    CREATE TABLE orca_workers (
      session_id TEXT PRIMARY KEY,
      execution_device_id TEXT
    );
  `);
  const db = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
  setCurrentDbClient(db, 'daemon-transfer-owner');

  const daemonSelfId = 'daemon-host-dev-1';
  const projectDirsPath = ownerScopedUserDataPath('project-directories.json');
  fs.mkdirSync(path.dirname(projectDirsPath), { recursive: true });
  fs.writeFileSync(
    projectDirsPath,
    JSON.stringify({
      directories: {
        [`device:${daemonSelfId}:${authorizedDir}`]: [],
        [`device:other-host-dev:${otherDeviceDir}`]: [],
      },
    }),
    'utf8',
  );

  let canRegisterFlag = true;
  let daemonOnline = true;
  const host = createHostDeviceLink({
    profileDir: profile,
    worktree: createHostWorktreeLifecycle(profile),
    version: 'test',
    sessionInTurn: () => false,
    // Deliberately unreachable: embedded DeviceLinkClient never handshakes, so client.getSelfDeviceId() stays null.
    getWsUrl: () => 'ws://127.0.0.1:1',
    getToken: async () => 'synthetic-host',
    canRegister: () => canRegisterFlag,
    invoke: async () => ({ status: 404, body: {} }),
    subscribe: () => () => {},
    createRuntimeSession: async () => { throw new Error('unused'); },
    closeRuntimeSession: async () => {},
  });

  t.after(async () => {
    await host.stop();
    if (prevDb?.client) setCurrentDbClient(prevDb.client, prevDb.ownerKey);
    else clearCurrentDbClient(db);
    sqlite.close();
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(root, { recursive: true, force: true });
  });

  // Daemon takes over BEFORE embedded client ever connects or receives a selfDeviceId.
  host.setDaemonEdgeStatus({ connected: true, issue: null, selfDeviceId: daemonSelfId });
  host.setDelegatedToDaemon(
    true,
    () => {},
    {
      isOnline: () => daemonOnline,
      getConnectionEpoch: () => 1,
      getPeerLinkGeneration: () => 1,
      sendPush: () => {},
    },
  );
  await host.setEnabled(true);
  host.handleDaemonInboundLinkAccepted({
    srcDeviceId: 'controller-desktop',
    connectionEpoch: 1,
    linkGeneration: 1,
    controllerName: 'Desktop',
    capabilities: [],
  });

  const callTransfer = (req) =>
    host.dispatchDaemonBusinessInvoke('controller-desktop', RESUMABLE_FILE_TRANSFER_CHANNEL, [req]);

  // 1. Upload direction: controller uploads a file into the `device:<daemonSelfId>:<dir>` workdir.
  const payload = Buffer.from('daemon-first bidirectional resumable transfer payload\n', 'utf8');
  const payloadSha = createHash('sha256').update(payload).digest('hex');
  const upInit = await callTransfer({
    action: 'init',
    direction: 'upload',
    fileName: 'daemon-note.txt',
    size: payload.length,
    sha256: payloadSha,
    target: { kind: 'workdir', workdir: authorizedDir },
    conflictPolicy: 'rename',
  });
  assert.equal(upInit.direction, 'upload');
  assert.ok(upInit.transferId);

  const upChunk = await callTransfer({
    action: 'chunk',
    transferId: upInit.transferId,
    offset: 0,
    data: payload.toString('base64'),
    chunkSha256: payloadSha,
  });
  assert.equal(upChunk.receivedBytes, payload.length);

  const upDone = await callTransfer({
    action: 'finalize',
    transferId: upInit.transferId,
  });
  assert.equal(upDone.sha256, payloadSha);
  const landedPath = path.join(authorizedDir, upDone.fileName);
  assert.equal(fs.readFileSync(landedPath, 'utf8'), payload.toString('utf8'));

  // 2. Download direction: controller downloads the file back from the same daemon-authorized workdir.
  const dlInit = await callTransfer({
    action: 'init',
    direction: 'download',
    source: { kind: 'workdir', workdir: authorizedDir, relPath: upDone.fileName },
  });
  assert.equal(dlInit.direction, 'download');
  assert.equal(dlInit.size, payload.length);
  assert.equal(dlInit.sha256, payloadSha);

  const dlChunk = await callTransfer({
    action: 'chunk',
    transferId: dlInit.transferId,
    offset: 0,
    length: payload.length,
  });
  assert.equal(Buffer.from(dlChunk.data, 'base64').toString('utf8'), payload.toString('utf8'));
  assert.equal(dlChunk.eof, true);
  await callTransfer({ action: 'finalize', transferId: dlInit.transferId });

  // 3. Another device's project key stays denied even while daemon selfDeviceId is known.
  await assert.rejects(
    callTransfer({
      action: 'init',
      direction: 'upload',
      fileName: 'blocked.txt',
      size: payload.length,
      sha256: payloadSha,
      target: { kind: 'workdir', workdir: otherDeviceDir },
    }),
    /FILE_TRANSFER_DENIED|unauthorized|not authorized/i,
  );

  // 4. Fail-closed when daemon selfDeviceId is unknown (null): both upload and download reject.
  host.setDaemonEdgeStatus({ connected: true, issue: null, selfDeviceId: null });
  await assert.rejects(
    callTransfer({
      action: 'init',
      direction: 'upload',
      fileName: 'unknown-dev.txt',
      size: payload.length,
      sha256: payloadSha,
      target: { kind: 'workdir', workdir: authorizedDir },
    }),
    /FILE_TRANSFER_DENIED|unauthorized|not authorized/i,
  );
  await assert.rejects(
    callTransfer({
      action: 'init',
      direction: 'download',
      source: { kind: 'workdir', workdir: authorizedDir, relPath: upDone.fileName },
    }),
    /FILE_TRANSFER_DENIED|unauthorized|not authorized/i,
  );

  // 5. Fail-closed when daemon edge is disconnected (even if selfDeviceId lingers).
  daemonOnline = false;
  host.setDaemonEdgeStatus({ connected: false, issue: null, selfDeviceId: daemonSelfId });
  await assert.rejects(
    callTransfer({
      action: 'init',
      direction: 'download',
      source: { kind: 'workdir', workdir: authorizedDir, relPath: upDone.fileName },
    }),
    /FILE_TRANSFER_DENIED|LINK_NOT_OPEN|NOT_CONNECTED|unauthorized|not authorized/i,
  );

  // 6. Fail-closed when account registration status is unavailable (`canRegister() === false`).
  daemonOnline = true;
  host.setDaemonEdgeStatus({ connected: true, issue: null, selfDeviceId: daemonSelfId });
  host.handleDaemonInboundLinkAccepted({
    srcDeviceId: 'controller-desktop',
    connectionEpoch: 2,
    linkGeneration: 2,
    controllerName: 'Desktop',
    capabilities: [],
  });
  canRegisterFlag = false;
  await assert.rejects(
    callTransfer({
      action: 'init',
      direction: 'upload',
      fileName: 'signed-out.txt',
      size: payload.length,
      sha256: payloadSha,
      target: { kind: 'workdir', workdir: authorizedDir },
    }),
    /FILE_TRANSFER_DENIED|REMOTE_DISABLED|unauthorized|not authorized/i,
  );
  await assert.rejects(
    callTransfer({
      action: 'init',
      direction: 'download',
      source: { kind: 'workdir', workdir: authorizedDir, relPath: upDone.fileName },
    }),
    /FILE_TRANSFER_DENIED|REMOTE_DISABLED|unauthorized|not authorized/i,
  );
});

/*
 * Test value (engineering-conventions §3.2)
 * - Basis: PR #15382 review — when Host loses registration eligibility (`canRegister()` flips false while
 *   the daemon edge is still online), Host's resumable file transfer handler must reject device-ID-independent
 *   paths too: default inbox, `local:` workdirs, and in-flight existing uploads/downloads (`chunk`, `resume`, `finalize`).
 * - Production entry: createHostDeviceLink + setDaemonEdgeStatus + setDelegatedToDaemon + dispatchDaemonBusinessInvoke.
 * - Coverage gap: previous regression only tested `device:<selfId>:<dir>` init rejection when `canRegister()` became false,
 *   leaving inbox, `local:` workdirs, and existing transfer follow-up actions uncovered.
 * - Minimal failing input: flipping `canRegister()` to false while daemon remains online previously allowed inbox init,
 *   `local:` workdir init, and existing upload/download `chunk`/`resume`/`finalize` to proceed.
 * - Tier: integration (real createHostDeviceLink, in-memory SQLite DB, temp profile/workdir, no external network).
 */
test('host resumable file transfer rejects inbox, local: workdir, and existing transfers immediately when canRegister() becomes false while daemon stays online', async t => {
  const prevDb = getCurrentDbClientSnapshot();
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-canregister-transfer-')));
  const profile = path.join(root, 'profile');
  const localWorkdir = path.join(root, 'local-project');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(localWorkdir, { recursive: true });

  configureAppDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: 'canregister-transfer-owner' });

  const sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      working_dir TEXT,
      project_dir TEXT,
      remote_host_id TEXT,
      agent_device_id TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      extra_dirs TEXT,
      writable_dirs TEXT
    );
    CREATE TABLE orca_workers (
      session_id TEXT PRIMARY KEY,
      execution_device_id TEXT
    );
  `);
  const db = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
  setCurrentDbClient(db, 'canregister-transfer-owner');

  const projectDirsPath = ownerScopedUserDataPath('project-directories.json');
  fs.mkdirSync(path.dirname(projectDirsPath), { recursive: true });
  fs.writeFileSync(
    projectDirsPath,
    JSON.stringify({
      directories: {
        [`local:${localWorkdir}`]: [],
      },
    }),
    'utf8',
  );

  const seedPayload = Buffer.from('0123456789abcdef'.repeat(4), 'utf8');
  const seedSha = createHash('sha256').update(seedPayload).digest('hex');
  fs.writeFileSync(path.join(localWorkdir, 'seed.txt'), seedPayload);

  let canRegisterFlag = true;
  const host = createHostDeviceLink({
    profileDir: profile,
    worktree: createHostWorktreeLifecycle(profile),
    version: 'test',
    sessionInTurn: () => false,
    getWsUrl: () => 'ws://127.0.0.1:1',
    getToken: async () => 'synthetic-host',
    canRegister: () => canRegisterFlag,
    invoke: async () => ({ status: 404, body: {} }),
    subscribe: () => () => {},
    createRuntimeSession: async () => { throw new Error('unused'); },
    closeRuntimeSession: async () => {},
  });

  t.after(async () => {
    await host.stop();
    if (prevDb?.client) setCurrentDbClient(prevDb.client, prevDb.ownerKey);
    else clearCurrentDbClient(db);
    sqlite.close();
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(root, { recursive: true, force: true });
  });

  host.setDaemonEdgeStatus({ connected: true, issue: null, selfDeviceId: 'daemon-host-dev-2' });
  host.setDelegatedToDaemon(
    true,
    () => {},
    {
      isOnline: () => true,
      getConnectionEpoch: () => 1,
      getPeerLinkGeneration: () => 1,
      sendPush: () => {},
    },
  );
  await host.setEnabled(true);
  host.handleDaemonInboundLinkAccepted({
    srcDeviceId: 'controller-desktop',
    connectionEpoch: 1,
    linkGeneration: 1,
    controllerName: 'Desktop',
    capabilities: [],
  });

  const callTransfer = (req) =>
    host.dispatchDaemonBusinessInvoke('controller-desktop', RESUMABLE_FILE_TRANSFER_CHANNEL, [req]);

  // Seed an active upload into the default inbox (device-ID-independent) and an active download from `local:` workdir.
  const partA = seedPayload.subarray(0, 32);
  const partB = seedPayload.subarray(32);
  const inboxUpload = await callTransfer({
    action: 'init',
    direction: 'upload',
    fileName: 'inbox-partial.txt',
    size: seedPayload.length,
    sha256: seedSha,
    target: { kind: 'inbox' },
    conflictPolicy: 'rename',
  });
  await callTransfer({
    action: 'chunk',
    transferId: inboxUpload.transferId,
    offset: 0,
    data: partA.toString('base64'),
    chunkSha256: createHash('sha256').update(partA).digest('hex'),
  });

  const localDownload = await callTransfer({
    action: 'init',
    direction: 'download',
    source: { kind: 'workdir', workdir: localWorkdir, relPath: 'seed.txt' },
  });
  const firstDlChunk = await callTransfer({
    action: 'chunk',
    transferId: localDownload.transferId,
    offset: 0,
    length: 32,
  });
  assert.equal(Buffer.from(firstDlChunk.data, 'base64').toString('utf8'), partA.toString('utf8'));

  // Host loses registration eligibility (e.g. auth refresh sets remoteIdentityReady = false) while daemon stays online.
  canRegisterFlag = false;

  // 1. Default inbox new upload must be rejected.
  await assert.rejects(
    callTransfer({
      action: 'init',
      direction: 'upload',
      fileName: 'inbox-denied.txt',
      size: seedPayload.length,
      sha256: seedSha,
      target: { kind: 'inbox' },
    }),
    /FILE_TRANSFER_DENIED/,
  );

  // 2. `local:` workdir new upload & download must be rejected.
  await assert.rejects(
    callTransfer({
      action: 'init',
      direction: 'upload',
      fileName: 'local-denied.txt',
      size: seedPayload.length,
      sha256: seedSha,
      target: { kind: 'workdir', workdir: localWorkdir },
    }),
    /FILE_TRANSFER_DENIED/,
  );
  await assert.rejects(
    callTransfer({
      action: 'init',
      direction: 'download',
      source: { kind: 'workdir', workdir: localWorkdir, relPath: 'seed.txt' },
    }),
    /FILE_TRANSFER_DENIED/,
  );

  // 3. Existing in-flight upload (chunk / resume / finalize) must be rejected.
  await assert.rejects(
    callTransfer({
      action: 'chunk',
      transferId: inboxUpload.transferId,
      offset: 32,
      data: partB.toString('base64'),
      chunkSha256: createHash('sha256').update(partB).digest('hex'),
    }),
    /FILE_TRANSFER_DENIED/,
  );
  await assert.rejects(
    callTransfer({ action: 'resume', transferId: inboxUpload.transferId }),
    /FILE_TRANSFER_DENIED/,
  );
  await assert.rejects(
    callTransfer({ action: 'finalize', transferId: inboxUpload.transferId }),
    /FILE_TRANSFER_DENIED/,
  );

  // 4. Existing in-flight download (chunk / resume / finalize) must be rejected.
  await assert.rejects(
    callTransfer({
      action: 'chunk',
      transferId: localDownload.transferId,
      offset: 32,
      length: 32,
    }),
    /FILE_TRANSFER_DENIED/,
  );
  await assert.rejects(
    callTransfer({ action: 'resume', transferId: localDownload.transferId }),
    /FILE_TRANSFER_DENIED/,
  );
  await assert.rejects(
    callTransfer({ action: 'finalize', transferId: localDownload.transferId }),
    /FILE_TRANSFER_DENIED/,
  );

  // 5. In-flight finalize when canRegister() flips false AFTER finalize enters atomicCommitStagedFile
  //    (overwrite target must remain untouched and no commit temp file left behind).
  canRegisterFlag = true;
  const overwriteTarget = path.join(localWorkdir, 'keep-original.txt');
  fs.writeFileSync(overwriteTarget, 'KEEP-ORIGINAL', 'utf8');
  const overwriteInit = await callTransfer({
    action: 'init',
    direction: 'upload',
    fileName: 'keep-original.txt',
    size: seedPayload.length,
    sha256: seedSha,
    target: { kind: 'workdir', workdir: localWorkdir },
    conflictPolicy: 'overwrite',
  });
  await callTransfer({
    action: 'chunk',
    transferId: overwriteInit.transferId,
    offset: 0,
    data: seedPayload.toString('base64'),
    chunkSha256: seedSha,
  });

  const origLstat = fs.promises.lstat;
  let targetLstatHits = 0;
  fs.promises.lstat = async (...args) => {
    const res = await origLstat.apply(fs.promises, args);
    if (String(args[0]) === overwriteTarget) {
      targetLstatHits += 1;
      // 2nd lstat is `beforeRename` right before atomic fs.rename inside atomicCommitStagedFile.
      if (targetLstatHits === 2) {
        canRegisterFlag = false;
      }
    }
    return res;
  };
  try {
    await assert.rejects(
      callTransfer({ action: 'finalize', transferId: overwriteInit.transferId }),
      /FILE_TRANSFER_DENIED/,
    );
  } finally {
    fs.promises.lstat = origLstat;
  }
  assert.equal(targetLstatHits, 2, 'expected lstat spy to hit both overwrite check and beforeRename check');
  assert.equal(fs.readFileSync(overwriteTarget, 'utf8'), 'KEEP-ORIGINAL');
  assert.deepEqual(
    fs.readdirSync(localWorkdir).filter((name) => name.startsWith('.cindy-commit-')),
    [],
  );
});
