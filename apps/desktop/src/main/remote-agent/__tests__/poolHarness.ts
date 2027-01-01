import { watchSessionPermissionChanges } from '../../maker-ipc/sessionPermissionChange';
import { setSendToSessionLockStage, withSendToSessionLock, withSendToSessionLockAndWake } from '../../maker-ipc/sendToSessionLock';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';

import { registerSendToSessionTool, XdtHelperToolRegistry, type SendToSessionCallback } from '@cindy/mcps';
import { canRecoverDirectSessionOrigin, isKeyedScriptDelivery } from '../../maker-ipc/queuedInputOrigin.js';
import { TaskActionAuthorizationError } from '../../maker-ipc/taskActionAuthorization.js';
import { sessionQueueOriginForDispatcher } from '../../maker-ipc/sessionControlService';
import { buildSessionCreatedBy, serializeSessionCreatedBy } from '../../../shared/sessionOrigin';
import { CREATE_SESSION_AND_ENQUEUE_CHANNEL, type RemoteAgentKind } from '@cindy/device-link';
import { ScriptTarget, transpileModule } from 'typescript';
import {
  AUTO_REVIEW_DELEGATED_CONTINUATION, AUTO_REVIEW_SOURCE_CONTENT, AUTO_REVIEW_USER_INTENT,
  consumesStartupUserPrompt, startReadsLocalStartupUserPrompt, toSessionDispatchOutcome, type AgentEvent, type AgentSessionHandle,
} from '@cindy/maker-core';
import type { GhostAgentTurnRunnerDeps } from '../../maker-ipc/ghostAgentTurnRunner';
import { prependHandoffToUserMessage } from '../../maker-ipc/agentHandoff';
import { isSessionAgentRequestReceipt, restoreAutoReviewUserIntent } from '../../maker-ipc/autoReviewUserIntent';
import { channelReplyRequestFor, channelTurnReservation, hostWakeRouteFor, stampHostWakeInput } from '../../maker-ipc/channelTurnSignal';
import { expect, vi } from 'vitest';
import {
  createMakerSendTransaction,
  isSubscriptionAccountUnavailableError,
  liveSharedClaudeNativeId,
  liveSharedNativeId,
  type MakerSendTransactionDeps,
} from '../../maker-ipc/makerSendTransaction';

import { createAgentSwitchBoundaryInsert } from '../../maker-ipc/agentSwitchDepsCore';
import type { DbClient } from '../../localDb/client/DbClient';
import { writeMessageRow, type MessageWriteBody, type MessageWriteOptions } from '../../localDb/messageWrite';
import { messages, sessions } from '../../localDb/schema';
import { tx as runInprocTx } from '../../localDb/worker/opHandlers/tx';
import { relocateForFreshStart } from '../../maker-ipc/sessionAgentSwitchHandler';
import { withSharedSessionResumeRecovery } from '../../maker-ipc/sharedSessionResumeRecovery';
import { enterImBootstrapSession } from '../../maker-ipc/imStartupDiagnostics';
import { isProviderShareAgentDeviceId, providerShareIdOfAgentDeviceId } from '../../../shared/providerShare';
import { RuntimePluginControlError } from '../../cindy-brain/runtimeControl';
import { SessionCreationCleanupPendingError } from '@cindy/maker-core';

import { createAcpLeadBriefingHandoff, prepareAcpRoleBriefingForStart } from '../../maker-ipc/orcaSessionStartOptions';
import { resolveAgentSendToSessionHint, resolveAgentSessionReadHint } from '@cindy/maker-shared/agent-input-projection';
import { dbToMakerEngineKind } from '../../../shared/agentKindConversion.js';
import { applySessionRuntimeOverrideForStart } from '../../maker-ipc/sessionRuntimeControl.js';
import type { ContextOverflowRolloverDeps } from '../../maker-ipc/contextOverflowRollover.js';
import { RemoteConnectionPool } from '../controller/connectionPool';
import { getDeviceLinkInvokeContext, runOutsideSharedTaskInvokeContext } from '../../device-link/invoke-context';
import { admitMobileBoundByokSelection } from '../../maker-ipc/mobileBoundByok';
import { prepareDispatcherReply } from '../../maker-ipc/archivedDispatcherRestoreCore.js';
import { remoteRunResume } from '../controller/readRecovery';
import { RemoteAgentRemoteError } from '../controller/runClient';
import { SharedCommandHandoff, getHeldCommands, discardHeldCommands } from '../controller/sharedBackgroundHandoff.js';
import { createBackgroundCommandAccess } from '../../maker-ipc/sessionBackgroundTasksSnapshot.js';
import { hostRewritesResumeId, probeSharedReconnectQuota, startRemoteAgentSession, takeStoppedSharedReconnectOffer, withSharedReconnectHandoff, withSharedReconnectOfferCapture, type StartRemoteAgentDeps } from '../controller/startRemote';
import { createRemoteAgentHost, type HostedStartInput } from '../host/runHost';
import type { RemoteAgentLimits } from '../../../shared/remoteAgentLimits';

export async function writeSharedAccountBoundary(
  session: { id: string; status: string; sdkSessionId: string | null; clearedAt: number | null },
  body: MessageWriteBody,
  options: MessageWriteOptions,
  hooks?: {
    beforePublishTx?(): void;
    afterPublishTx?(): void;
    settled?(published: boolean): void;
  },
) {
  const sqlite = new Database(':memory:');
  try {
    sqlite.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, status TEXT NOT NULL, sdk_session_id TEXT, cleared_at INTEGER, list_message_count INTEGER
      );
      CREATE TABLE messages (
        id TEXT PRIMARY KEY, client_id TEXT NOT NULL, session_id TEXT NOT NULL, role TEXT NOT NULL,
        content TEXT NOT NULL, tool_use_id TEXT, agent_meta TEXT, agent_kind TEXT, created_at INTEGER NOT NULL, rewind_at INTEGER,
        UNIQUE (session_id, client_id)
      );
    `);
    sqlite.prepare('INSERT INTO sessions (id, status, sdk_session_id, cleared_at) VALUES (?, ?, ?, ?)')
      .run(session.id, session.status, session.sdkSessionId, session.clearedAt);
    const syncSession = () => sqlite.prepare('UPDATE sessions SET status = ?, sdk_session_id = ?, cleared_at = ? WHERE id = ?')
      .run(session.status, session.sdkSessionId, session.clearedAt, session.id);
    const client = {
      drizzle: drizzle(sqlite, { schema: { messages, sessions } }),
      tx: async (name: string, args: { publication?: string }) => {
        if (args.publication !== 'publish') return runInprocTx(sqlite, { name, args });
        hooks?.beforePublishTx?.();
        syncSession();
        const result = runInprocTx(sqlite, { name, args });
        hooks?.afterPublishTx?.();
        syncSession();
        return result;
      },
    } as unknown as DbClient;
    return await writeMessageRow(client, session.id, body, options);
  } finally {
    hooks?.settled?.(sqlite.prepare('SELECT 1 FROM messages WHERE client_id = ? AND rewind_at IS NULL').get(body.clientId) !== undefined);
    sqlite.close();
  }
}

export function sharedAccountSendTransaction(ports: Pick<MakerSendTransactionDeps,
  'getSession' | 'captureSharedReconnectRecovery' | 'bootstrapSession' | 'peekPendingHandoff'
  | 'consumePendingHandoff' | 'createDbMessage' | 'reconcileCreateOptsWithDb' | 'readScheduledPermissions'>
  & Partial<Pick<MakerSendTransactionDeps, 'readAutoReviewHistory' | 'onSharedReconnectClaimed'
    | 'onSharedReconnectFailed' | 'onSharedReconnectFinished' | 'prepareUnhealthySession' | 'applyPendingAgentSwitch'
    | 'prepareSendUserMessage' | 'isSessionRunningError'>>) {
  const noop = () => {};
  return createMakerSendTransaction({
    planOrcaRosterNote: async () => null,
    getResolvedMainLocale: () => null,
    getMainClassicalStyle: () => 'plain',
    readMcpAppModelContext: async () => ({ text: '', assertCurrent: async () => {}, consume: noop }),
    getSessionMeta: async () => null,
    closeSession: async () => {},
    closeSessionIfCurrent: async () => {},
    preflightBotRuntimeResources: async () => {},
    ensureRemoteReadyForSessionStart: async () => {},
    readSessionWorkingDirFromDb: async () => null,
    checkWorkDirExists: async () => true,
    statDirectory: async () => ({ isDirectory: () => true }),
    readWorkingDirectoryRecoveryCreateOpts: async () => { throw new Error('Unexpected workdir recovery'); },
    buildCreateOptsWithStderr: opts => opts,
    synthesizeOrcaVendorOptionsFromDb: async () => false,
    readSessionExtraDirsFromDb: async () => [],
    withRehydrateCloseSuppressed: async (_id, run) => run(),
    isOrcaMcpHydrated: () => true,
    markOrcaRoleIfNeeded: async () => {},
    broadcastSessionCreated: noop,
    prepareSendUserMessage: async (_id, message) => message as never,
    isMobileClientInvoke: () => false,
    isSessionRunningError: () => false,
    log: { info: noop, warn: noop },
    ...ports,
  });
}

const registerSource = fs.readFileSync(new URL('../../maker-ipc/register.ts', import.meta.url), 'utf8').replace(/\r\n?/g, '\n');
function compileRegisterPart(startAt: string, endAt: string, wrap: (source: string) => string) {
  const start = registerSource.indexOf(startAt);
  const end = registerSource.indexOf(endAt, start);
  if (start < 0 || end < 0) throw new Error(`Missing register.ts fixture entry: ${startAt}`);
  return transpileModule(wrap(registerSource.slice(start, end)), {
    compilerOptions: { target: ScriptTarget.ES2022 },
  }).outputText;
}
const compiledBootstrap = compileRegisterPart('  async function bootstrapSession(', '  installLocalAgentVisibleSessionHost(', source =>
  `${source}
return (opts, assertCurrent, reconnect) => bootstrapSession(opts, assertCurrent, false, reconnect);`);
const compiledCapture = compileRegisterPart('  const captureSharedReconnectRecovery:', '  async function sendUserMessageWithAwaitedGitBaseline(', source =>
  `${source}
return captureSharedReconnectRecovery;`);
const compiledAutomaticEnqueue = compileRegisterPart('    onAutomaticEnqueue: (', '    onRejectedUserTurn:', source =>
  `return ({${source}}).onAutomaticEnqueue;`);
const compiledStopAll = compileRegisterPart('  const backgroundCommands = createBackgroundCommandAccess({',
  '  const piSubagentControl = createPiSubagentControl({', source => source);
const compiledAccountHandoff = compileRegisterPart('    needsNativeSessionHandoff:', '    classifyCodexHistory:',
  source => `return ({${source}}).needsNativeSessionHandoff;`);

const compiledSendToSessionInternal = compileRegisterPart('  async function sendToSessionInternal(', '\n  const welcomeDispatchReceipts', source => source);
const compiledDirectSend = compileRegisterPart('  async function sendUserMessageWithAwaitedGitBaseline(', '\n  async function readSenderIdentity(', source => source);
const compiledEnqueueSessionMessage = compileRegisterPart('  async function enqueueSendToSessionMessage(', '  const workerInputs =', source => source);
const compiledCollabSendToSession = compileRegisterPart('    sendToSession: async (params', ',\n    enableOrca:', source =>
  `return ({${source}, sendInternal: sendToSessionInternal});`);
const mcpSource = fs.readFileSync(new URL('../../mcp-integrations/mcp-providers.ts', import.meta.url), 'utf8').replace(/\r\n?/g, '\n');
const compiledToolAdapter = transpileModule(`return ({${mcpSource.slice(
  mcpSource.indexOf('      sendToSession: guardSharedTaskDispatch('),
  mcpSource.indexOf('      botMessaging: {'),
)}}).sendToSession;`, { compilerOptions: { target: ScriptTarget.ES2022 } }).outputText;

export function sharedAccountSessionTool(dispatcherSessionId: string, ports: Record<string, unknown>) {
  const noop = () => {};
  const none = async () => undefined;
  const query = { from: () => query, where: () => query, limit: async () => [] };
  const dbClient = { drizzle: { select: () => query } };
  const owner = { client: dbClient, userId: 'fixture', clientEpoch: 1 };
  const bindings = {
    getDbClient: () => dbClient,
    getCurrentDbClientSnapshot: () => owner,
    assertBotDmThreadInputAllowed: none,
    botSessionLinks: {}, eq: noop, isShadowedCompanionSession: () => false, isCompanionShadowed: noop,
    assertTaskActionCurrent: none, hasTaskActionAuthorization: () => false, readTaskActionDispatchReceipt: () => undefined,
    orcaPeerCollabHubForEvents: null,
    captureDataOwnerBroadcastScope: noop, isDataOwnerBroadcastScopeCurrent: () => true,
    captureSessionAgentRequest: async (_id: string, message: string) => ({ message }),
    AUTO_REVIEW_DELEGATED_CONTINUATION, AUTO_REVIEW_SOURCE_CONTENT, AUTO_REVIEW_USER_INTENT,
    isSessionAgentRequestReceipt, restoreAutoReviewUserIntent, verifiedOwnerRequestText: noop,
    isDeviceLinkInvoke: () => false,
    hostPluginInputSource: noop, readSenderIdentity: async () => ({}), sessionQueueOriginForDispatcher, canRecoverDirectSessionOrigin, isKeyedScriptDelivery,
    buildSessionCreatedBy, serializeSessionCreatedBy,
    withPluginTaskService: none, getSessionActiveInputClientIds: () => [],
    awaitAgentInputQueueSnapshotPersistence: none,
    extractPlainText: String, assertReviewExternalInputAllowed: none, syncBotLanePermission: none,
    reconcileBotModelRoute: none, refreshBotCapabilityEpochBeforeSend: none, assertSessionNotRestarting: noop,
    modelChoiceStore: { read: async () => null },
    runDesktopModelGroupBeforeSend: async () => ({ switched: false }),
    handoffProvisioningHolder: null,
    withSendToSessionLock,
    withSendToSessionLockAndWake,
    prepareDispatcherReply, turnNotificationRegistry: { getActiveRecord: noop },
    scheduledModelScope: { restoreBeforeSend: none }, agentSwitchPending: new Map(), BOT_GROUP_CLIENT_ID_PREFIX: 'bot-group:',
    prepareUnhealthySessionForSend: none, notifyAgentIslandUserPrompt: noop, dispatchAgentIslandUserPrompt: noop,
    rollbackAgentIslandUserPrompt: noop, commitAgentIslandUserPrompt: noop, runAcceptedCallback: none,
    isSessionRunningError: () => false, assertDesktopSendDispatched: (result: { accepted: boolean }) => {
      if (!result.accepted) throw new Error('send did not dispatch');
    },
    log: { info: noop, warn: noop },
    permissionModeOrAsk: (mode: string) => mode, bindTaskActionInput: noop, UI_ACTION_TRIGGER_PREFIX: '[UI_ACTION_TRIGGER]',
    toSessionDispatchOutcome, readSessionSource: none, assertCindyMakeSessionAvailable: noop, prepareUpstreamMergeTurn: noop,
    app: { getPath: () => '/fixture' }, isCindyMakeWorktreePath: () => false, withCindyMakeProjectUse: (_dir: string, _work: string, run: () => unknown) => run(),
    shouldPrependMobileClientPromptNote: () => false, noteChannelTurnSource: () => noop, channelTurnSourceFor: noop,
    channelReplyRequestFor, channelTurnReservation, hostWakeRouteFor, stampHostWakeInput, prependHandoffToUserMessage,
    beginTurnChangeSetAtDispatch: none, clearPendingTurnChangeSets: noop, gitSnapshotCoordinator: null,
    deferredProductTurnFailureGate: { clearSession: noop }, touchSessionActivityInDb: none, ackSessionTurnEndedDurable: none,
    tagDirectSessionModelGroupInput: none, tagDirectSessionBotFallbackInput: none,
    isProviderShareAgentDeviceId,
    TaskActionAuthorizationError,
    maker: {
      getSession: () => null,
    },
    whenUserPromptInvalidationSettled: async () => undefined,
    whenColdCodexMarkerSweepSettled: async () => undefined,
    readCodexHistoryHasProductPrompt: async () => null,
    writeCodexHistoryHasProductPrompt: async () => undefined,
    captureHostPersonalization: async () => {},
    startReadsLocalStartupUserPrompt,
    consumesStartupUserPrompt,
    ...ports,
  };
  const directSend = 'sendUserMessageWithAwaitedGitBaseline' in ports ? '' : compiledDirectSend;
  const collab = new Function(...Object.keys(bindings), `${compiledSendToSessionInternal}
    ${directSend}
    ${compiledEnqueueSessionMessage}
    ${compiledCollabSendToSession}`)(...Object.values(bindings));
  const toolBindings = {
    guardSharedTaskDispatch: (_dispatcherOf: unknown, send: unknown) => send,
    tryGetOrcaCollabService: () => collab,
    movedTaskRejection: () => null,
    reportGroupTaskResumed: none,
    TaskActionAuthorizationError,
  };
  const sendToSession: SendToSessionCallback = new Function(...Object.keys(toolBindings), compiledToolAdapter)(...Object.values(toolBindings));
  const registry = new XdtHelperToolRegistry();
  registerSendToSessionTool(registry, {
    sendToSession,
    getSessionContext: () => ({ sessionId: dispatcherSessionId, workingDir: '/controller/work', agentKind: 'claude-code' }),
  });
  const call = async (targetSessionId: string, message: string) => {
    const result = await registry.call('send_to_session', { target_session_id: targetSessionId, message });
    const body = result.content[0];
    if (body?.type !== 'text') throw new Error('Missing send_to_session receipt');
    return JSON.parse(body.text);
  };
  return Object.assign(call, { sendInternal: collab.sendInternal as GhostAgentTurnRunnerDeps['send'] });
}

export function sharedAccountHandoffProbe(
  needsSubscriptionAccountHandoff: NonNullable<ContextOverflowRolloverDeps['needsNativeSessionHandoff']>,
  groupDeviceId?: string,
): NonNullable<ContextOverflowRolloverDeps['needsNativeSessionHandoff']> {
  const bindings = { needsSubscriptionAccountHandoff, applySessionRuntimeOverrideForStart,
    readProviderGroupBinding: () => groupDeviceId ? { groupDeviceId } : null,
    dbToMakerEngineKind, remoteBackgroundInvoke: vi.fn() };
  return new Function(...Object.keys(bindings), compiledAccountHandoff)(...Object.values(bindings));
}

export function sharedAccountRegisterWiring(ports: Record<string, unknown> & {
  getSessionRowSnapshotStrict(): Promise<{ id: string; sdkSessionId?: string | null; clearedAt: number | null }>;
  setSdkSessionId(id: string | null): void;
}): Pick<MakerSendTransactionDeps,
  'bootstrapSession' | 'captureSharedReconnectRecovery'> & {
  onAutomaticEnqueue: NonNullable<import('../../maker-ipc/agent-input-coordinator').AgentInputCoordinatorDeps['onAutomaticEnqueue']>;
} {
  const noop = () => {};
  const none = async () => null;
  const readRow = { from: () => readRow, where: () => readRow, limit: async () => [] };
  type Row = Awaited<ReturnType<typeof ports.getSessionRowSnapshotStrict>>;
  const same = (field: keyof Row, value: unknown) => (row: Row) => row[field] === value;
  const bindings = {
    permissionModeOrAsk: (mode: string) => mode,
    getInstanceConfig: () => null,
    contextOverflowRolloverHolder: undefined,
    autoResumeBookkeeping: { supersedeUnclaimedErrorForUserIntervention: noop },
    failPendingSchedulerAutoResume: noop,
    publishUiSessionIntervention: noop,
    currentSessionCreationSignal: noop,
    createOwnerBoundStartupSignal: (signals: (AbortSignal | undefined)[]) => ({
      signal: AbortSignal.any(signals.filter((signal): signal is AbortSignal => !!signal)), close: noop,
    }),
    captureHostPersonalization: async () => {},
    setSendToSessionLockStage,
    remoteRunResume,
    captureDataOwnerBroadcastScope: noop,
    isDataOwnerBroadcastScopeCurrent: () => true,
    applyPersistedCindyMakeMarker: noop,
    readSessionSource: none,
    orcaRemoteWorkersForHost: null,
    applyProviderGroupAssignment: none,
    worktreeManager: { assertPrecreatedSessionNotCancelled: noop },
    workingDirectoryRecovery: { resolve: (_id: string, dir: string) => dir, observe: async () => {}, isFallback: () => false },
    options: { waitForAccountProviderModelsReady: noop },
    resolveAgentSendToSessionHint,
    resolveAgentSessionReadHint,
    readSessionAcpSendToSessionHint: async () => undefined,
    getSelfDeviceId: () => 'test-device',
    applySessionRuntimeOverrideForStart: noop,
    applyPersistedReviewMode: noop,
    applyOrcaInstructions: () => false,
    prepareAcpRoleBriefingForStart,
    acpLeadBriefings: createAcpLeadBriefingHandoff({ currentOwner: () => null, readActiveTeamId: async () => undefined, readRole: async () => null }),
    applyProjectContextInjection: () => false,
    prepareDirectoryGrantsForBootstrap: noop,
    readSessionWritableDirsFromDb: none,
    hydrateProviderIdBeforeSessionStart: noop,
    readSessionAgentDeviceId: none,
    restorePersonalModelRoute: noop,
    assertTaskPromptCurrent: noop,
    agentHandoffPending: { readGeneration: () => 0 },
    resolveDesktopHandoffWindow: noop,
    commitContextRebuild: noop,
    markProjectContextIfNeeded: noop,
    persistAndHydrateSessionProvider: noop,
    wireSessionToIpc: noop,
    markOrcaMcpHydratedIfNeeded: noop,
    worktreeStore: { get: noop },
    maker: {
      getSession: () => null,
    },
    whenUserPromptInvalidationSettled: async () => undefined,
    whenColdCodexMarkerSweepSettled: async () => undefined,
    readCodexHistoryHasProductPrompt: async () => null,
    writeCodexHistoryHasProductPrompt: async () => undefined,
    startReadsLocalStartupUserPrompt,
    consumesStartupUserPrompt,
    getDbClient: () => ({ drizzle: {
      select: () => readRow,
      update: () => ({ set: (patch: { sdkSessionId: string | null }) => ({
        where: (matches: (row: Row) => boolean) => ({
          run: async () => {
            if (!matches(await ports.getSessionRowSnapshotStrict())) return { changes: 0 };
            ports.setSdkSessionId(patch.sdkSessionId);
            return { changes: 1 };
          },
        }),
      }) }),
    } }),
    sessions: { id: 'id', sdkSessionId: 'sdkSessionId', clearedAt: 'clearedAt' },
    eq: same,
    isNull: (field: keyof Row) => same(field, null),
    and: (...checks: Array<((row: Row) => boolean) | undefined>) =>
      (row: Row) => checks.every(check => !check || check(row)),
    getSessionProvider: noop,
    getActiveCatalog: () => ({ providers: [] }),
    builtinAgentKindOrNull: noop,
    setSessionEffort: noop,
    setSessionFastMode: noop,
    PROVIDER_GROUP_SUPERSEDED_ERROR: 'Provider group recovery was superseded',
    log: { warn: noop, debug: noop },
    captureSessionRuntimeControlOwnerEpoch: noop,
    sessionRuntimeControlOwnerEpochMatches: () => true,
    getSessionRuntimeControlSnapshot: () => ({ generation: 0 }),
    isAppSessionBoundaryPending: () => false,
    providerShareAccessEpoch: () => 0,
    findReceivedShare: () => ({ status: 'active' }),
    retainGuardedProviderShareInvoke: () => () => {},
    withRehydrateCloseSuppressed: (_id: string, run: () => unknown) => run(),
    createSessionStartTimer: () => ({ lap: noop, attempt: noop, finish: noop }),
    logSessionStartTiming: noop,
    enterImBootstrapSession,
    RuntimePluginControlError, SessionCreationCleanupPendingError,
    withSharedSessionResumeRecovery, withSharedReconnectHandoff, runOutsideSharedTaskInvokeContext, isProviderShareAgentDeviceId,
    getDeviceLinkInvokeContext, CREATE_SESSION_AND_ENQUEUE_CHANNEL, admitMobileBoundByokSelection,
    watchSessionPermissionChanges, liveSharedClaudeNativeId, liveSharedNativeId, isSubscriptionAccountUnavailableError, RemoteAgentRemoteError,
    createAgentSwitchBoundaryInsert, relocateForFreshStart,
    parseProviderShareAgentDeviceId: providerShareIdOfAgentDeviceId,
    SharedCommandHandoff, probeSharedReconnectQuota, takeStoppedSharedReconnectOffer, withSharedReconnectOfferCapture,
    readReplayHistoryPage: async (id: string) => ({ messages: await (ports.listMessagesForAgentHandoff as
      ((...args: unknown[]) => Promise<unknown[]>) | undefined)?.(id, 2000, undefined, 'replay') ?? [], complete: true }),
    readAgentHandoffHistoryPage: async (
      id: string,
      opts?: { limit?: number | null; after?: unknown; role?: string },
    ) => {
      const list = ports.listMessagesForAgentHandoff as ((...args: unknown[]) => Promise<unknown[]>) | undefined;
      return {
        messages: list ? await list(id, opts?.limit ?? 2000, opts?.after, opts?.role ?? 'replay') : [],
        complete: true,
      };
    },
    ...ports,
  };
  const load = (body: string) => {
    const fixtureScope = new Proxy({}, { get(_target, key) {
      throw new Error(`poolHarness fixture binding drifted from register.ts: ${String(key)}`);
    } });
    return new Function('fixtureScope', ...Object.keys(bindings), `with (fixtureScope) { ${body} }`)(fixtureScope, ...Object.values(bindings));
  };
  const bootstrapSession = load(compiledBootstrap);
  const captureSharedReconnectRecovery = load(compiledCapture);
  return {
    bootstrapSession,
    captureSharedReconnectRecovery,
    onAutomaticEnqueue: load(compiledAutomaticEnqueue),

  };
}

export function registerSharedAccountStopAll(ports: Record<string, unknown>): void {
  const wiring = { createBackgroundCommandAccess, getHeldCommands, discardHeldCommands, ...ports };
  new Function(...Object.keys(wiring), compiledStopAll)(...Object.values(wiring));
}

export interface PoolScenarioOptions {
  kind: RemoteAgentKind;
  root: string;
  projectDir?: string;
  expectResumable?: boolean;
  model: string;
  rgPath: string;
  startHosted(input: HostedStartInput): Promise<AgentSessionHandle>;
  deps?: Partial<StartRemoteAgentDeps>;
  modelRequests(): string[];
  afterFirstTurn?(handle: AgentSessionHandle): Promise<void> | void;
  afterResumedTurn?(handle: AgentSessionHandle): Promise<void> | void;
}

const SHORT_IDLE_MINUTES = 100 / 60_000;
const passTime = (ms: number) => vi.setSystemTime(Date.now() + ms);

export async function exerciseConnectionPool(options: PoolScenarioOptions): Promise<void> {
  const project = options.projectDir ?? path.join(options.root, `pool-project-${options.kind}`);
  const tag = randomUUID().slice(0, 8);
  const hostRoot = path.join(options.root, `pool-host-${options.kind}-${tag}`);
  fs.mkdirSync(project, { recursive: true });
  let limits: RemoteAgentLimits = { perDevice: 1, total: 64 };
  let idleMinutes = SHORT_IDLE_MINUTES;
  const started: HostedStartInput[] = [];
  const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
    readLimits: () => limits,
    isAgentAvailable: (kind) => kind === options.kind,
    startHosted: (input) => {
      started.push(input);
      return options.startHosted(input);
    },
    isControllerAuthorized: () => true,
    captureOwner: () => 'owner',
    isOwnerCurrent: () => true,
    runsRoot: hostRoot,
  });
  const pool = new RemoteConnectionPool({ idleMinutes: () => idleMinutes, checkMs: 3_600_000, now: () => Date.now() });
  let opens = 0;
  const closedBy: string[] = [];
  const handles: AgentSessionHandle[] = [];
  const open = async (name: string, withPool = true) => {
    const handle = await startRemoteAgentSession(options.kind, {
      sessionId: `pool-${options.kind}-${tag}-${name}`,
      workingDir: project,
      model: options.model,
      permissionMode: 'bypassPermissions',
    }, {
      invoke: async (args) => {
        const request = JSON.parse(JSON.stringify(args[0])) as { op?: string };
        if (request.op === 'open') opens += 1;
        if (request.op === 'close') closedBy.push(name);
        return JSON.parse(JSON.stringify(await host.handle('controller-1', request) ?? null));
      },
      rgPath: options.rgPath,
      prepareMcp: async () => ({ servers: new Map(), dispose() {} }),
      collectProjectFiles: async () => [],
      isGitRepo: async () => false,
      newId: randomUUID,
      ...options.deps,
      ...(withPool ? { pool } : {}),
    });
    handle.setInteractionResolver(async () => ({ kind: 'permission', behavior: 'allow' }));
    handles.push(handle);
    return handle;
  };
  const events = new Map<AgentSessionHandle, AgentEvent[]>();
  const turn = async (handle: AgentSessionHandle, content: string) => {
    let seen = events.get(handle);
    if (!seen) {
      const list: AgentEvent[] = [];
      seen = list;
      events.set(handle, list);
      void (async () => {
        for await (const event of handle.events()) list.push(event);
      })();
    }
    const doneBefore = seen.filter((event) => event.type === 'done').length;
    await handle.send({ type: 'user', content });
    await vi.waitFor(() => {
      const terminal = seen!.find((event) => event.type === 'error' && (event.data as { isTerminal?: boolean }).isTerminal !== false);
      if (terminal) throw new Error(`terminal error: ${JSON.stringify(terminal.data)}`);
      expect(seen!.filter((event) => event.type === 'done').length).toBeGreaterThan(doneBefore);
    }, { timeout: 90_000, interval: 50 });
  };
  vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
  try {
    const a = await open('a');
    await turn(a, 'Remember the codeword PINEAPPLE-42.');
    await options.afterFirstTurn?.(a);
    const nativeA = a.id;
    expect(nativeA).not.toBe('<pending>');
    const resumable = !hostRewritesResumeId(nativeA, { workingDir: project, homeDir: os.homedir(), extraDirs: [], writableDirs: [] });
    expect(resumable).toBe(options.expectResumable ?? true);
    passTime(150);
    if (!resumable) {
      opens = 0;
      await expect(open('b')).rejects.toThrow('[REMOTE_AGENT_BUSY] [DEVICE_LIMIT]');
      expect(opens).toBe(1);
      expect(closedBy).toEqual([]);
      await a.close({ reason: 'navigation' });
    } else {
      const b = await open('b');
      expect(host.limitUsage().total).toBe(1);
      expect(started.at(-1)!.options.resumeSessionId).toBeUndefined();
      await turn(b, 'Hello from b.');
      passTime(150);
      const requestsBefore = options.modelRequests().length;
      await turn(a, 'What was the codeword?');
      expect(host.limitUsage().total).toBe(1);
      expect(started.at(-1)!.options.resumeSessionId).toBe(nativeA);
      const resumed = options.modelRequests().slice(requestsBefore);
      expect(resumed.length).toBeGreaterThan(0);
      expect(resumed.some((body) => body.includes('PINEAPPLE-42') && body.includes('What was the codeword?'))).toBe(true);
      expect(events.get(a)!.some((event) => event.type === 'error')).toBe(false);
      await options.afterResumedTurn?.(a);

      idleMinutes = 30;
      opens = 0;
      await expect(open('c')).rejects.toThrow('[REMOTE_AGENT_BUSY] [DEVICE_LIMIT]');
      expect(opens).toBe(1);
      idleMinutes = 0;
      passTime(150);
      opens = 0;
      await expect(open('c')).rejects.toThrow('[DEVICE_LIMIT]');
      expect(opens).toBe(1);
      idleMinutes = SHORT_IDLE_MINUTES;
      for (const handle of [a, b]) await handle.close({ reason: 'navigation' });
    }
    expect(host.limitUsage().total).toBe(0);

    limits = { perDevice: 2, total: 64 };
    const e = await open('e');
    const outside = await open('outside', false);
    expect(host.limitUsage().total).toBe(2);
    passTime(150);
    opens = 0;
    closedBy.length = 0;
    const d = await open('d');
    expect(opens).toBe(2);
    expect(closedBy).toEqual(['e']);
    expect(host.limitUsage().total).toBe(2);
    for (const handle of [e, outside, d]) await handle.close({ reason: 'navigation' });
    expect(host.limitUsage().total).toBe(0);

    limits = { perDevice: 5, total: 64 };
    const p1 = await open('p1');
    passTime(150);
    const p2 = await open('p2');
    passTime(20);
    const p3 = await open('p3');
    expect(host.limitUsage().total).toBe(3);
    passTime(150);
    closedBy.length = 0;
    await open('p4');
    await vi.waitFor(() => expect(host.limitUsage().total).toBe(3), { timeout: 30_000 });
    expect(closedBy).toHaveLength(1);
    const released = ({ p1, p2, p3 } as Record<string, AgentSessionHandle>)[closedBy[0]];
    expect(released).toBeDefined();
    const beforeAgain = started.length;
    await turn(released, 'Back again.');
    expect(started.length).toBe(beforeAgain + 1);
    expect(started.at(-1)!.options.resumeSessionId).toBeUndefined();
    expect(events.get(released)!.some((event) => event.type === 'error')).toBe(false);
  } finally {
    vi.useRealTimers();
    await Promise.allSettled(handles.map((handle) => handle.close({ reason: 'navigation' })));
    await host.abortAll();
    host.dispose();
  }
}
