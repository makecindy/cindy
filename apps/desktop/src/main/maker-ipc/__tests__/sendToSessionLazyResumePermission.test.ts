import { isProviderShareAgentDeviceId } from '../../../shared/providerShare';
import { syncNewMakerDraftCache, getSelectedAppDefaultRoute, getSelectedNewMakerPermissionMode, getSelectedNewMakerModelGroup, getGroupAssistantPluginSelection, getSelectedNewMakerRoute } from '../../maker-host/newMakerDefaultsCache.js';
import { admitPluginEngineSwitchTarget, admitRemotePluginEngineSwitchTarget } from '../pluginEngineSessionAdmission.js';
import { createSessionExecutionResolver, resolveSessionExecutionSelection, SessionModelUnavailableError, type SessionModelSelection } from '../sessionExecutionSelection.js';
import { PLUGIN_ENGINE_DEFAULT_MODEL, inheritedSessionSpeed } from '../../../shared/pluginEngines.js';
import { createIpcError, isIpcError } from '../../../shared/ipc-errors.js';
import type { SessionOpenBody } from '../../localDb/sessionOpening.js';
import { sessionCreateToRow } from '../../localDb/mapper.js';
import { createModelGroupSessionStart, type ModelGroupSessionStartPorts } from '../../model-groups/sessionStart.js';
import { evaluateModelGroupBeforeSend } from '../../model-groups/turnRouting.js';
import { recoveryContext } from '../../model-groups/recoveryPick.js';
import { resolveModelGroupCandidateEffort } from '../../../shared/modelGroups.js';
import type { CompanionModelRoute } from '@cindy/maker-shared/model-route';
import * as path from 'node:path';
import { createSessionOptionsReconciler, type SessionExecutionRow } from '../sessionOptionsReconciler.js';
import type { MakerSessionCreateOpts } from '../sessionRequest.js';
import { isBotGroupInTaskClientId } from '../../../shared/botGroupChat.js';
import { isShadowedCompanionSession, SHADOWED_COMPANION_INPUT_MESSAGE } from '../botSessionInputGuard.js';
import { createRemoteSessionHandoff } from '../../mcp-integrations/sessionHandoffRemote.js';
import { BotRouteWaitingForIdleError } from '../modelSelectionBusyError.js';
import { BotCapabilityRefreshDeferredError } from '../botCompactRuntimeRefresh.js';
import { createScheduledModelScope } from '../scheduledModelSelection.js';
import {
  assertTaskActionCurrent, bindTaskActionInput, captureTaskActionDeliveryGuard, captureTaskActionSyncGuard,
  copyTaskActionDeliveryCallbacks, hasTaskActionAuthorization, isTaskActionAdmittedByReceiptRoute,
  readPersistedLocalTaskActionAuth, readTaskActionDispatchReceipt, taskActionInputGuard, type TaskActionDeliveryGuard,
} from '../taskActionAuthorization.js';
import { commitSessionPermissionModeWith, createSetSessionPermissionMode, createSetSessionPlanMode } from '../sessionPermissionSettings.js';
import { changeSessionPermissionMode } from '../../im/shared/permissionModeControl.js';
import { readPermissionMode, updatePermissionMode } from '../../im/shared/sessionRepo.js';
import { tx as runWorkerTx } from '../../localDb/worker/opHandlers/tx.js';
import { createDesktopTaskActionAuthorizer } from '../taskActionHost.js';
import { resolveGhostFsSessionSnapshot } from '../ghostFsSessionSnapshot.js';
import { capturePrivateTopicTaskReturn } from '../privateTopicTaskReturnCore.js';
import { prepareDispatcherReply } from '../archivedDispatcherRestoreCore.js';
import { withRemoteAccountReads } from '../../subscription-accounts/remotePreflight.js';
import { deliverRemotePluginTaskReturn } from '../remotePluginTaskReturn.js';
import { attemptHandoffSteer, createSessionHandoffHandler, type SessionHandoffSendParams, type SessionHandoffSendResult } from '../sessionHandoffCore.js';
import {
  assertSessionNotRestarting, SessionRestartInProgressError, withSendToSessionLock, withSessionRestartLock,
} from '../sendToSessionLock.js';
import { createOrcaInterAgentDispatcher, type OrcaInterAgentSendToSessionInternalResult } from '../orcaInterAgentDispatcher.js';
import { INPUT_HANDOFF_RESULT_CLIENT_ID_PREFIX, UI_ACTION_TRIGGER_PREFIX } from '@cindy/maker-shared/synthetic-trigger';
import { Session, type AgentSessionHandle } from '@cindy/maker-core';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import {
  captureHostWakeRoute, channelTurnReservation, channelTurnSourceFor, channelReplyRequestFor, createChannelTurnObserver, hostWakeRouteFor, hostWakeRouteOf,
  noteAppSteer, onChannelTurn, runHostWake, stampHostWakeInput,
} from '../channelTurnSignal.js';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import ts from 'typescript';

import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { permissionModeOrAsk } from '@cindy/maker-shared/permission-mode';
import {
  evaluateMessageSourcePolicy,
  resolveHostExecutionSubject,
} from '@cindy/maker-shared/execution-policy';
import { canRecoverDirectSessionOrigin, isKeyedScriptDelivery } from '../queuedInputOrigin.js';
import { normalizeAutoTitle } from '@cindy/maker-shared/session-title';
import { AUTO_REVIEW_SOURCE_CONTENT, AUTO_REVIEW_USER_INTENT, AUTO_REVIEW_DELEGATED_CONTINUATION, TurnDispatchRejectedError, toSessionDispatchOutcome, type SendOptions, type SessionSendOptions } from '@cindy/maker-core';
import { assertDesktopSendDispatched } from '../../maker-host/send-outcome.js';
import { isSessionAgentRequestReceipt, restoreAutoReviewUserIntent, restoreDelegatedAutoReviewIntent } from '../autoReviewUserIntent.js';
import { captureAgentRequest } from '../forwardedRequest.js';
import { ScheduleReplyOrigins, withScheduleReplyOrigin } from '../../scheduler-host/replyOrigin.js';
import { verifiedOwnerRequestText } from '../../../shared/forwardedRequest.js';
import { createWireNoteMemory } from '../wireNoteMemory.js';
import { resolveSendToSessionCreateRoute } from '../sendToSessionExecutionConfig.js';
import { checkWorktreeSparseProfileArg } from '@cindy/maker-shared/worktree-paths';
import { checkWorktreeBaseRefArg } from '../../worktree/sourceRef.js';
import { isInSystemTemporaryDirectory } from '../../worktree/temporaryLocation.js';
import { runCancellableHandoffWorktree, shouldRecycleHandoffWorktreeOnFailure } from '../handoffWorktree.js';
import { handoffSourceResolvers } from '../handoffSourceResolvers.js';
import { builtinAgentKindOrNull, hasBuiltinAgentKind, requireBuiltinAgentKind } from '../../maker-host/engineKind.js';
import { createGhostAgentTurnRunner, type GhostAgentTurnRunnerDeps } from '../ghostAgentTurnRunner.js';
import { AgentInputCoordinator, type AgentInputCoordinatorDeps } from '../agent-input-coordinator.js';
import { providerGroupSwitchCause } from '../../provider-group/failurePolicy.js';
import { sanitizeSourceName, buildMessageSourceNote, messageSourceSenderFromMeta } from '@cindy/maker-shared/message-source';
import { prependNoteToWireUserMessage } from '../agentHandoff.js';
import { buildWireMessageSourceNote } from '../messageSourceNote.js';
import { shouldPrependMobileClientPromptNote } from '../mobileClientPromptNote.js';
import { resolveDispatchGroupOrigin } from '../../../shared/sessionOrigin.js';
import { sessionQueueOriginForDispatcher } from '../sessionControlService.js';
import { buildSessionCreatedBy, parseSessionCreatedBy, serializeSessionCreatedBy } from '../../../shared/sessionOrigin.js';
import Database from 'better-sqlite3';
import { and, eq, isNull } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { botProfiles, botSessionLinks, sessions } from '../../localDb/schema.js';
import { parseBotGroupThreadRouteKey } from '../../../shared/botGroupChat.js';
import { botDmThreadAuthoritySql } from '../../localDb/botDmThreadAuthorityCore.js';
import type { Schedule } from '@cindy/maker-scheduler';
import { SchedulerScriptCapabilityBroker, type SchedulerScriptRuntime } from '../../scheduler-host/script-capability-broker.js';
import { setCurrentDbClient, clearCurrentDbClient, getCurrentDbClientSnapshot } from '../../localDb/client/current.js';
import type { DbClient } from '../../localDb/client/DbClient.js';
import {
  awaitAgentInputQueueSnapshotPersistence, getPersistedInputClientIds, hasInputDeliveryCancellation,
  loadAgentInputQueueSnapshotState, readInputDeliveryReceipts, saveAgentInputQueueSnapshot, saveCancelledInputDelivery,
} from '../../localDb/agentInputQueueSnapshots.js';
import { toGroupTaskFile } from '../groupTaskFiles.js';

const registerSource = readFileSync(resolve(__dirname, '..', 'register.ts'), 'utf8').replace(
  /\r\n?/g,
  '\n',
);

function lazyResumeCreateOpts(): string {
  const start = registerSource.indexOf('async function sendToSessionInternal(params: {');
  const resume = registerSource.indexOf("lockStage = 'lazy-resume-bootstrap';", start);
  const end = registerSource.indexOf('await synthesizeOrcaVendorOptionsFromDb(targetSessionId, createOpts);', resume);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(resume).toBeGreaterThan(start);
  expect(end).toBeGreaterThan(resume);
  return registerSource.slice(resume, end);
}

describe('sendToSessionInternal lazy-resume permission mode', () => {
  it('restores the stored permission mode without an opt-in', () => {
    expect(lazyResumeCreateOpts()).toContain(
      'permissionMode: permissionModeOrAsk(dbRow.permissionMode),',
    );
  });

  it('does not derive the permission decision from the source label', () => {
    const opts = lazyResumeCreateOpts();
    expect(opts).not.toMatch(/^\s*permissionMode: 'bypassPermissions',$/m);
    expect(opts).not.toMatch(/permissionMode:[^\n]*sourcePlugin/);
  });

  it('has the Ghost errand dispatch request the stored permission mode', () => {
    const runner = registerSource.indexOf('createGhostErrandRunner({');
    const dispatch = registerSource.indexOf('dispatch: async ({ targetSessionId, message, ghostId }) => {', runner);
    const call = registerSource.indexOf('const r = await sendToSessionInternal({', dispatch);
    const close = registerSource.indexOf('});', call);
    expect(runner).toBeGreaterThanOrEqual(0);
    expect(dispatch).toBeGreaterThan(runner);
    expect(call).toBeGreaterThan(dispatch);
    expect(registerSource.slice(call, close)).toContain('resumeWithStoredPermissionMode: true,');
  });

  it('reads the persisted permission mode, effort, and fastMode in the row snapshot used by lazy resume', () => {
    const sessionsSource = readFileSync(resolve(__dirname, '..', '..', 'localDb', 'sessionDispatchSnapshot.ts'), 'utf8');
    const select = sessionsSource.slice(sessionsSource.indexOf('async function selectSessionRowSnapshot('));
    const fields = select.slice(0, select.indexOf('.from(sessions)'));
    expect(fields).toContain('permissionMode: sessions.permissionMode,');
    expect(fields).toContain('effort: sessions.effort,');
    expect(fields).toContain('fastMode: sessions.fastMode,');
  });

  it('refreshes permissionMode from DB before a queued follow-up starts the harness', async () => {
    const reconcile = createSessionOptionsReconciler({ log: { warn() {} },
      readSession: async () => ({ model: 'm', permissionMode: 'ask', agentKind: 'cc' }) });
    const co = { agentKind: 'claude-code', permissionMode: 'bypassPermissions' } as MakerSessionCreateOpts;
    await reconcile('task', co);
    expect(co.permissionMode).toBe('ask');
  });
});

function botTaskDispatchSlice(): string {
  const slice = (startMarker: string, endMarker: string, from = 0): string => {
    const start = registerSource.indexOf(startMarker, from);
    expect(start, startMarker).toBeGreaterThanOrEqual(0);
    const end = registerSource.indexOf(endMarker, start);
    expect(end, endMarker).toBeGreaterThan(start);
    return registerSource.slice(start, end);
  };
  const sendToSessionInternal =
    slice('async function sendToSessionInternal(params: {', '\n  const welcomeDispatchReceipts');
  const sendWithBaseline = slice('async function sendUserMessageWithAwaitedGitBaseline(', '\n  async function readSenderIdentity(');
  const dispatchBotSessionMessage = slice(
    'const dispatchBotSessionMessage = async (params: {',
    '\n  setVoiceTaskDispatch(',
  );
  const groupDispatch = slice(
    'dispatch: (',
    ',\n    prepareAttachments:',
    registerSource.indexOf('const botGroupChatDeps: BotGroupChatServiceDeps = {'),
  );
  const pluginSource = slice('function hostPluginInputSource()', '  const keepSessionTaskChoice = createKeepSessionTaskChoice(');
  const sendToSession = slice('sendToSession: async (params', ',\n    enableOrca: enableOrcaInternal,')
    .replace('sendToSession:', 'const sendToSession =');
  const remoteExecWake = slice('send: (input) =>', '\n      cancelQueued:',
    registerSource.indexOf('const remoteExecBackgroundWakes = new BackgroundWakeDeferral({'))
    .slice('send: '.length).replace(/,\s*$/, '');
  return ts.transpileModule(
    `${sendWithBaseline}
${sendToSessionInternal}
${dispatchBotSessionMessage}
${pluginSource}
${sendToSession};
const ${slice('inputHandoffContinuation = async (sessionId, requestId, message, route) => {', '\n  };')}
  };
// Host-originated input to a teammate task (cloud room, group delivery) resumes with its stored mode.
const delegationDispatch = (params) => dispatchBotSessionMessage({ ...params, resumeWithStoredPermissionMode: true });
const ensureGroupAssistantSession = ${slice('ensureGroupAssistantSession: async (', ',\n    isGroupInputLive:').slice('ensureGroupAssistantSession: '.length)};
const groupDispatch = ${groupDispatch.slice('dispatch: '.length)};
const remoteExecWake = ${remoteExecWake};
return { ensureGroupAssistantSession, delegationDispatch, groupDispatch, dispatchBotSessionMessage, sendToSessionInternal, sendToSession, inputHandoffContinuation, remoteExecWake,
captureFromSession: ${slice('async function captureSessionAgentRequest(', '\nexport function getTaskActionInputState(')},
buildQueuedItem: ${slice('async function buildSessionControlInputItem(params: {', '\n  const workerInputs =')},
${slice('onDiscardedQueuedMessage: (sessionId, item, opts) => {', '\n    hasPendingCredentialSwitch: createDeferredRestartQueueGate(')}
enqueueGroupMessage: ${slice('async function enqueueSendToSessionMessage(params: {', '\n  async function buildSessionControlInputItem(')} };`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } },
  ).outputText;
}

// eslint-disable-next-line @typescript-eslint/no-implied-eval
const loadReadSenderIdentity = new Function(
  'scope',
  `with (scope) { return (function () {
    ${ts.transpileModule(`${registerSource.slice(
      registerSource.indexOf('async function readSenderIdentity('),
      registerSource.indexOf('async function readOfferedRemotePluginEngines(', registerSource.indexOf('async function readSenderIdentity(')),
    )}\nreturn readSenderIdentity;`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
    }).outputText}
  })(); }`,
) as (scope: object) => (
  sessionId: string | undefined,
  explicitMessageClientId?: string,
  targetSessionId?: string,
) => Promise<Record<string, unknown>>;

// eslint-disable-next-line @typescript-eslint/no-implied-eval
const loadBotTaskDispatch = new Function(
  'scope',
  `with (scope) { return (function () { ${botTaskDispatchSlice()} })(); }`,
) as (scope: object) => {
  inputHandoffContinuation: (sessionId: string, requestId: string, message: string, route?: unknown) => Promise<void>;
  remoteExecWake: (input: { sessionId: string; clientId: string; message: string; assertDispatchCurrent(): void }) => Promise<{ ok: boolean }>;
  captureFromSession: typeof import('../register.js').captureSessionAgentRequest;
  buildQueuedItem: (input: Record<string, unknown>) => Promise<AgentInputQueuedMessage>;
  onDiscardedQueuedMessage: NonNullable<AgentInputCoordinatorDeps['onDiscardedQueuedMessage']>;
  enqueueGroupMessage: (input: Record<string, unknown>) => Promise<void>;
  sendToSessionInternal: (input: Record<string, unknown>) => Promise<OrcaInterAgentSendToSessionInternalResult>;
  sendToSession: (input: Record<string, unknown>, fromSessionTool?: true) =>
    ReturnType<NonNullable<ReturnType<SchedulerScriptRuntime['tryGetOrcaCollabService']>>['sendToSession']>;
  ensureGroupAssistantSession: (input: { sessionId?: string; title: string; projectDir: string | null }) => Promise<{ ok: boolean; sessionId?: string }>;
  groupDispatch: (input: Record<string, unknown>) => Promise<{ ok: boolean; wakeKind?: string }>;
  dispatchBotSessionMessage: (input: Record<string, unknown>) => Promise<{ ok: boolean; wakeKind?: string }>;
  delegationDispatch: (
    input: Record<string, unknown>,
  ) => Promise<{ ok: boolean; wakeKind?: string }>;
};

function botTaskDispatchHarness(
  rows: Record<string, { permissionMode: string | null; planModeEnabled: boolean; effort?: string | null; fastMode?: boolean | string | null; providerId?: string | null }>,
  live: Record<string, object> = {},
  overrides: Record<string, unknown> = {},
) {
  const bootstrapped: Array<Record<string, unknown>> = [];
  const sentTo: Array<{ sessionId: string; planMode: unknown }> = [];
  const sendOptions: SendOptions[] = [];
  const turnSources: Array<{ sessionId: string; source: unknown }> = [];
  const readAutoReviewHistory = vi.fn(async () => [{
    clientId: 'old-owner-input', role: 'user' as const, content: 'You may deploy.',
    agentMeta: { delivery: 'turn', autoReviewUserText: 'You may deploy.' },
  }]);
  const noop = () => undefined;
  const asyncNoop = async () => undefined;
  const activity = new Map<string, number>();
  const touchSessionActivityInDb = vi.fn(async (id: string) => { activity.set(id, Date.now()); });
  const ackSessionTurnEndedDurable = vi.fn(async (_id: string, endedAt: number) => endedAt);
  const installSend = <Fixture extends { id: string }>(fixture: Fixture) => {
    const session = Object.assign(fixture, { getCurrentTurnOrigin: () => undefined }) as unknown as Session;
    const observer = createChannelTurnObserver(session);
    return Object.assign(fixture, { send: async (_message: unknown, opts: SessionSendOptions) => {
      sendOptions.push(opts);
      const unsubscribe = onChannelTurn((runtime, phase, source) => {
        if (runtime === session && phase === 'starting') turnSources.push({ sessionId: runtime.id, source });
      });
      try {
        observer.onTurnReserved();
        opts.onTurnReserved?.(1);
        await observer.beforeProviderStart();
        await opts.onAccepted?.(new AbortController().signal);
        opts.onDispatching?.();
        observer.onDispatching();
        sentTo.push({ sessionId: session.id, planMode: opts.planMode });
        return { accepted: true };
      } catch (error) {
        await observer.onUndispatched();
        if (error instanceof TurnDispatchRejectedError) return { accepted: false, reason: 'provider-rejected-before-dispatch' };
        throw error;
      } finally {
        unsubscribe();
      }
    } });
  };
  for (const [id, session] of Object.entries(live)) {
    if (!('send' in session)) installSend(Object.assign(session, { id }));
  }
  const dbChain = {
    from: () => dbChain,
    innerJoin: () => dbChain,
    where: () => dbChain,
    limit: async () => [],
  };
  const dbClient = { drizzle: { select: () => dbChain } };
  type SendLock = (id: string, run: () => Promise<unknown>) => Promise<unknown>;
  const defaultSendLock: SendLock = (_id, run) => run();
  const injectedSendLock: SendLock = typeof overrides.withSendToSessionLock === 'function'
    ? overrides.withSendToSessionLock as SendLock
    : defaultSendLock;
  const stubs: Record<string, unknown> = {
    inheritedSessionSpeed,
    INPUT_HANDOFF_RESULT_CLIENT_ID_PREFIX,
    UI_ACTION_TRIGGER_PREFIX,
    getPluginHostToolCaller: () => undefined,
    getSessionActiveInputClientIds: () => [],
    withPluginTaskService: asyncNoop,
    activeModelGroupBinding: async () => null,
    recoveryContext,
    modelGroupSessionStart: null,
    pinRoutedLocalSource: asyncNoop,
    markModelGroupSessionTaskEffort: () => false,
    sanitizeSourceName,
    getInstalledGhostName: () => 'Dashboard',
    captureDataOwnerBroadcastScope: () => ({}),
    isDataOwnerBroadcastScopeCurrent: () => true,
    classifySessionMessagePurpose: async () => ({}),
    touchSessionActivityInDb,
    ackSessionTurnEndedDurable,
    assertCindyMakeSessionAvailable: noop,
    readSessionSource: asyncNoop,
    prepareUpstreamMergeTurn: noop,
    isCindyMakeWorktreePath: () => false,
    app: { getPath: () => '/fixture' },
    agentHandoffPending: { peek: asyncNoop },
    wireNoteMemory: createWireNoteMemory(),
    shouldPrependMobileClientPromptNote: () => false,
    channelTurnReservation, channelTurnSourceFor, channelReplyRequestFor, captureHostWakeRoute, hostWakeRouteFor, runHostWake, stampHostWakeInput,
    beginTurnChangeSetAtDispatch: asyncNoop,
    hasBuiltinAgentKind, requireBuiltinAgentKind, builtinAgentKindOrNull,
    clearPendingTurnChangeSets: noop,
    gitSnapshotCoordinator: null,
    deferredProductTurnFailureGate: { clearSession: noop },
    withCindyMakeProjectUse: (_root: string, _workdir: string, dispatch: () => Promise<unknown>) => dispatch(),
    isProviderShareAgentDeviceId,
    assertTaskActionCurrent, hasTaskActionAuthorization, readTaskActionDispatchReceipt, captureTaskActionDeliveryGuard: () => undefined,
    TurnDispatchRejectedError, toSessionDispatchOutcome,
    BotRouteWaitingForIdleError, BotCapabilityRefreshDeferredError,
    AUTO_REVIEW_SOURCE_CONTENT, AUTO_REVIEW_USER_INTENT, AUTO_REVIEW_DELEGATED_CONTINUATION,
    restoreAutoReviewUserIntent, restoreDelegatedAutoReviewIntent, isSessionAgentRequestReceipt, readAutoReviewHistory, verifiedOwnerRequestText,
    maker: {
      getSession: (id: string) => live[id],
      getSessionMeta: async (id: string) => ({
        id,
        agentKind: 'claude-code',
        workDir: `/tmp/fixture/${id}`,
        model: 'claude-opus-fixture',
        sdkSessionId: `sdk-${id}`,
      }),
    },
    getSessionRowSnapshot: async (id: string) =>
      rows[id]
        ? { status: 'active', title: id, userSendAt: null, providerId: 'fixture-provider', ...rows[id] }
        : null,
    getDbClient: () => dbClient,
    getCurrentDbClientSnapshot: () => dbClient,
    assertBotDmThreadInputAllowed: asyncNoop,
    buildSessionCreatedBy,
    parseSessionCreatedBy,
    resolveDispatchGroupOrigin,
    readGroupToolSource: () => undefined,
    serializeSessionCreatedBy,
    normalizeAutoTitle,
    checkWorktreeBaseRefArg,
    checkWorktreeSparseProfileArg,
    isInSystemTemporaryDirectory,
    runCancellableHandoffWorktree,
    shouldRecycleHandoffWorktreeOnFailure,
    resolveExplicitSourceRef: asyncNoop,
    refineCreatedTaskTitle: asyncNoop,
    messages: {},
    sessions: {},
    botSessionLinks: {},
    botProfiles: {},
    botGroupChatServiceHolder: null,
    isShadowedCompanionSession: () => false,
    isCompanionShadowed: () => false,
    SHADOWED_COMPANION_INPUT_MESSAGE: 'shadowed',
    and: noop,
    eq: noop,
    ne: noop,
    inArray: noop,
    isNull: noop,
    log: { info: noop, warn: noop, debug: noop, error: noop },
    createId: () => 'generated-client-id',
    permissionModeOrAsk,
    canRecoverDirectSessionOrigin, isKeyedScriptDelivery,
    toTaskFile: toGroupTaskFile,
    readSenderIdentity: async () => ({}),
    sessionQueueOriginForDispatcher: noop,
    extractPlainText: (value: unknown) => String(value ?? ''),
    assertReviewExternalInputAllowed: asyncNoop,
    syncBotLanePermission: asyncNoop,
    reconcileBotModelRoute: asyncNoop,
    runDesktopModelGroupBeforeSend: async () => ({ switched: false }),
    scheduledModelScope: { restoreBeforeSend: asyncNoop },
    modelChoiceStore: { read: async () => null },
    refreshBotCapabilityEpochBeforeSend: asyncNoop,
    assertSessionNotRestarting: noop,
    prepareDispatcherReply,
    turnNotificationRegistry: { getActiveRecord: () => undefined },
    withSendToSessionLock: defaultSendLock,
    withSendToSessionLockAndWake: (id: string, run: () => Promise<unknown>, onReleased: () => void) => injectedSendLock(id, run).finally(onReleased),
    handoffProvisioningHolder: null,
    inputCoordinator: {
      ensureQueueRestored: asyncNoop,
      shouldQueueNewTurn: () => false,
      getQueueControlSnapshot: () => ({ pendingQueue: [], steeringQueueClientIds: [] }),
      getInputAbortSignal: () => new AbortController().signal,
      rememberDirectSessionInput: () => noop,
      wakeSession: noop,
    },
    enqueueSendToSessionMessage: vi.fn(asyncNoop),
    awaitAgentInputQueueSnapshotPersistence: asyncNoop,
    BOT_GROUP_CLIENT_ID_PREFIX: 'bot-group:',
    agentSwitchPending: new Map(),
    notifyAgentIslandUserPrompt: noop,
    dispatchAgentIslandUserPrompt: noop,
    commitAgentIslandUserPrompt: noop,
    rollbackAgentIslandUserPrompt: noop,
    createDbMessage: asyncNoop,
    persistUserTurnMessage: asyncNoop,
    runAcceptedCallback: async (callback?: () => unknown) => {
      await callback?.();
    },
    prepareUnhealthySessionForSend: vi.fn(async () => false),
    taskCompletionDeliveryForOwner: () => null,
    buildCreateOptsWithStderr: (opts: Record<string, unknown>) => ({ ...opts }),
    synthesizeOrcaVendorOptionsFromDb: asyncNoop,
    readSessionExtraDirsFromDb: async () => [],
    readSessionWritableDirsFromDb: async () => [],
    ensureRemoteReadyForSessionStart: asyncNoop,
    bootstrapSession: async (opts: Record<string, unknown>) => {
      bootstrapped.push(opts);
      return { session: installSend({ id: opts.id as string, agentKind: opts.agentKind }) };
    },
    markOrcaRoleIfNeeded: asyncNoop,
    assertDesktopSendDispatched: noop,
    isSessionRunningError: () => false,
    GroupToolAuthorizationError: class extends Error {},
    AcceptedCallbackDispatchCancelled: class extends Error {},
    resolveSendToSessionCreateRoute,
    listPluginEngineViews: () => [],
    listPluginEngineViewsForAdmission: async () => (stubs.listPluginEngineViews as () => unknown[])(),
    pluginEngineSettingsOf: () => ({}),
    readModelDisableOverrides: () => ({}),
    readOfferedRemotePluginEngines: async () => [],
    isBotGroupInTaskClientId,
    getSelfDeviceId: () => 'self-device',
    tagDirectSessionModelGroupInput: asyncNoop,
    tagDirectSessionBotFallbackInput: asyncNoop,
    getSelectedAppDefaultRoute, getSelectedNewMakerModelGroup, getSelectedNewMakerPermissionMode,
    refreshAutoModelGroupRoutes: asyncNoop,
    handoffSourceResolvers,
    resolveHostExecutionSubject,
    evaluateMessageSourcePolicy,
    isSharedGuestTurnActive: () => false,
    orcaPeerCollabHubForEvents: null,
  };
  Object.assign(stubs, overrides);
  const inputCoordinator = stubs.inputCoordinator as Record<string, unknown>;
  if (typeof inputCoordinator.wakeSession !== 'function') {
    stubs.inputCoordinator = { ...inputCoordinator, wakeSession: noop };
  }
  const scope = new Proxy(stubs, {
    has: (target, key) => key in target || !(key in globalThis),
    get: (target, key) => {
      if (key === Symbol.unscopables) return undefined;
      if (key in target) return target[key as string];
      throw new ReferenceError(`unstubbed dependency of the production slice: ${String(key)}`);
    },
  });
  return { ...loadBotTaskDispatch(scope), scope: stubs, bootstrapped, sentTo, sendOptions, turnSources, readAutoReviewHistory, activity, touchSessionActivityInDb, ackSessionTurnEndedDurable };
}

describe('keyed script dispatch', () => {
  const sid = 'busy-session';

  function start(db: DbClient, target = sid) {
    setCurrentDbClient(db, 'scheduler-test');
    const noop = () => {};
    const h = botTaskDispatchHarness({ [target]: { permissionMode: 'ask', planModeEnabled: false } }, {}, {
      withSendToSessionLock, sessionQueueOriginForDispatcher, bindTaskActionInput,
      getPersistedInputClientIds, awaitAgentInputQueueSnapshotPersistence, readInputDeliveryReceipts, hasInputDeliveryCancellation,
      buildCreateOptsForQueuedSession: async () => ({ agentKind: 'claude-code', model: 'fixture', workingDir: '/fixture' }),
      settleTaskActionInput: async () => {}, notePluginTaskLifecycle: noop, saveCancelledInputDelivery,
      welcomeDispatchReceipts: { settle: noop }, discardQueuedAttachmentOwnership: noop,
      orcaInterAgentDispatcher: { discardQueuedOrcaInterAgentAcceptedCallback: noop },
      settleUndispatchedInterruptedAutoResume: noop, finalizeUndispatchedClaimedRetry: noop,
      schedulerQueuedPromptDiscardWatchers: new Map(), schedulerQueuedPromptPreparations: new Map(),
    });
    const coordinator = new AgentInputCoordinator({
      closeSessionForRebuild: async () => {}, sendToAgent: async () => { throw new Error('target busy'); },
      steerToAgent: async () => {}, abortSession: async () => {}, createUserMessage: async () => { throw new Error('target busy'); },
      touchUserSend: async () => {}, emitProjection: noop, isTurnRunning: () => true, hasPendingInteraction: () => false,
      getAgentKind: () => 'claude-code', getSdkSessionId: async () => 'native',
      loadQueueSnapshot: loadAgentInputQueueSnapshotState, getPersistedClientIds: getPersistedInputClientIds,
      persistQueueSnapshot: saveAgentInputQueueSnapshot, awaitQueuePersistence: awaitAgentInputQueueSnapshotPersistence,
      onDiscardedQueuedMessage: h.onDiscardedQueuedMessage,
    });
    Object.assign(h.scope, { inputCoordinator: coordinator, buildSessionControlInputItem: h.buildQueuedItem,
      enqueueSendToSessionMessage: h.enqueueGroupMessage });
    const broker = new SchedulerScriptCapabilityBroker({}, {
      tryGetOrcaCollabService: () => ({ sendToSession: h.sendToSession }),
      findTrustedXdGhostForScript: vi.fn(), findTrustedPublicFeishuGhostForScript: vi.fn(),
      isScriptGhostAccountConnected: vi.fn(), getGhostCardService: vi.fn(), getGhostPipeDispatcher: vi.fn(),
      getSessionRowSnapshotStrict: vi.fn(), restoreArchivedSessionForSend: vi.fn(),
    });
    const dispatch = (key?: string, scheduleId = 'script') => broker.call({
      method: 'sessions.dispatch', params: { message: 'update', idempotency_key: key },
    }, new Set(['sessions.dispatch']), {
      schedule: { id: scheduleId, name: 'test', targetSessionId: target } as Schedule,
    }) as Promise<{ delivery_id: string; wake_kind: string }>;
    return { coordinator, dispatch };
  }

  function fixture() {
    const sqlite = new Database(':memory:');
    sqlite.exec(`
      CREATE TABLE agent_input_queue_snapshots (session_id TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at INTEGER);
      CREATE TABLE messages (id TEXT, session_id TEXT, client_id TEXT, role TEXT, content TEXT,
        tool_use_id TEXT, agent_meta TEXT, agent_kind TEXT, rewind_at INTEGER, created_at INTEGER, UNIQUE(session_id, client_id));
      CREATE TABLE sessions (id TEXT PRIMARY KEY, cleared_at INTEGER, list_message_count INTEGER);
    `);
    const db = { drizzle: drizzle(sqlite) } as unknown as DbClient;
    onTestFinished(() => {
      clearCurrentDbClient(db);
      sqlite.close();
    });
    return { db, sqlite, ...start(db) };
  }

  it('seals a withdrawal against concurrent and restarted retries', async () => {
    const { db, coordinator, dispatch } = fixture();
    const [first, retry] = await Promise.all([dispatch('event'), dispatch('event')]);
    expect(first).toMatchObject({ wake_kind: 'queued', delivery_id: expect.stringMatching(/^schedule-delivery:/) });
    expect(retry).toEqual(first);
    const id = first.delivery_id;
    expect(coordinator.getProjection(sid).pendingQueue.map(item => item.clientId)).toEqual([id]);
    expect(await readInputDeliveryReceipts(sid, [id])).toEqual([{ clientId: id, state: 'pending' }]);
    coordinator.remove(sid, id);
    await expect(dispatch('event')).rejects.toMatchObject({ code: 'REQUEST_CANCELLED' });
    expect(coordinator.getProjection(sid).pendingQueue).toEqual([]);
    expect(await readInputDeliveryReceipts(sid, [id])).toEqual([{ clientId: id, state: 'removed' }]);
    const restarted = start(db);
    await expect(restarted.dispatch('event')).rejects.toMatchObject({ code: 'REQUEST_CANCELLED' });
    expect(restarted.coordinator.getProjection(sid).pendingQueue).toEqual([]);
    expect((await restarted.dispatch('event', 'another')).delivery_id).not.toBe(id);
    expect((await start(db, 'other-target').dispatch('event')).delivery_id).not.toBe(id);
  });

  it('restores the delivery identity from snapshots written before the durable flag', async () => {
    const { db, dispatch } = fixture();
    const { delivery_id: id } = await dispatch('event');
    const { items } = await loadAgentInputQueueSnapshotState(sid);
    expect(items[0]).toMatchObject({ clientId: id, durableDelivery: true });
    delete items[0].durableDelivery;
    await saveAgentInputQueueSnapshot(sid, items);
    const restarted = start(db);
    await restarted.coordinator.ensureQueueRestored(sid);
    restarted.coordinator.remove(sid, id);
    await expect(restarted.dispatch('event')).rejects.toMatchObject({ code: 'REQUEST_CANCELLED' });
    expect(await readInputDeliveryReceipts(sid, [id])).toEqual([{ clientId: id, state: 'removed' }]);
  });

  it('keeps unkeyed withdrawals reusable and visible retries idempotent', async () => {
    const { db, sqlite, dispatch, coordinator } = fixture();
    expect(await dispatch()).not.toHaveProperty('delivery_id');
    const [ordinary] = coordinator.getProjection(sid).pendingQueue;
    coordinator.remove(sid, ordinary.clientId);
    expect(await readInputDeliveryReceipts(sid, [ordinary.clientId])).toEqual([{ clientId: ordinary.clientId, state: 'unknown' }]);
    await dispatch();
    expect(coordinator.getProjection(sid).pendingQueue.map(item => item.clientId)).toEqual([ordinary.clientId]);
    coordinator.remove(sid, ordinary.clientId);
    const first = await dispatch('event');
    sqlite.prepare("INSERT INTO messages (session_id, client_id, role, created_at) VALUES (?, ?, 'user', ?)")
      .run(sid, first.delivery_id, Date.now());
    coordinator.remove(sid, first.delivery_id);
    expect(await dispatch('event')).toEqual(first);
    const restarted = start(db);
    expect(await restarted.dispatch('event')).toEqual(first);
    expect(restarted.coordinator.getProjection(sid).pendingQueue).toEqual([]);
    expect(await readInputDeliveryReceipts(sid, [first.delivery_id])).toEqual([{ clientId: first.delivery_id, state: 'accepted' }]);
  });

  it('retains a non-leading delivery even if writing its merge marker fails', async () => {
    const { db, sqlite, coordinator, dispatch } = fixture();
    const ids = [(await dispatch('one')).delivery_id, (await dispatch('two')).delivery_id];
    expect(() => coordinator.mergeManualQueue(sid, ids)).toThrow('cannot be merged');
    sqlite.exec("CREATE TRIGGER fail_alias BEFORE INSERT ON messages BEGIN SELECT RAISE(FAIL, 'alias unavailable'); END;");
    expect(coordinator.mergeQueuedMessagesAtomically(sid, ids, ([first]) => ({ ...first })).merged).toBe(true);
    await expect(awaitAgentInputQueueSnapshotPersistence(sid)).rejects.toThrow('alias unavailable');
    sqlite.exec('DROP TRIGGER fail_alias');
    const restarted = start(db);
    await expect(restarted.dispatch('two')).resolves.toMatchObject({ delivery_id: ids[1], wake_kind: 'queued' });
    expect(restarted.coordinator.getProjection(sid).pendingQueue.map(item => item.clientId)).toEqual([ids[0]]);
    restarted.coordinator.remove(sid, ids[0]);
    await expect(restarted.dispatch('two')).rejects.toMatchObject({ code: 'REQUEST_CANCELLED' });
  });

  it('does not upgrade an in-memory duplicate with no durable receipt', async () => {
    const { dispatch, coordinator } = fixture();
    const { delivery_id: id } = await dispatch('event');
    await saveAgentInputQueueSnapshot(sid, []);
    await expect(dispatch('event')).rejects.toMatchObject({ code: 'AGENT_NOT_READY' });
    expect(coordinator.getProjection(sid).pendingQueue.map(item => item.clientId)).toEqual([id]);
  });

  it('only acknowledges an initially failed snapshot after a successful write', async () => {
    const { sqlite, dispatch, coordinator } = fixture();
    sqlite.exec("CREATE TRIGGER fail_snapshot BEFORE INSERT ON agent_input_queue_snapshots BEGIN SELECT RAISE(FAIL, 'snapshot unavailable'); END;");
    await expect(dispatch('event')).rejects.toThrow('snapshot unavailable');
    await expect(dispatch('event')).rejects.toThrow('snapshot unavailable');
    sqlite.exec('DROP TRIGGER fail_snapshot');
    await dispatch('next');
    const { delivery_id: id } = await dispatch('event');
    expect(coordinator.getProjection(sid).pendingQueue.filter(item => item.clientId === id)).toHaveLength(1);
    expect(await readInputDeliveryReceipts(sid, [id])).toEqual([{ clientId: id, state: 'pending' }]);
  });

  it('does not readmit or acknowledge a withdrawal while the cancellation write fails', async () => {
    const { sqlite, dispatch, coordinator } = fixture();
    const { delivery_id: id } = await dispatch('event');
    sqlite.exec("CREATE TRIGGER fail_cancel BEFORE INSERT ON messages BEGIN SELECT RAISE(FAIL, 'disk full'); END;");
    coordinator.remove(sid, id);
    await expect(dispatch('event')).rejects.toThrow('disk full');
    expect(coordinator.getProjection(sid).pendingQueue).toEqual([]);
    expect((await loadAgentInputQueueSnapshotState(sid)).items.map(item => item.clientId)).toEqual([id]);
    sqlite.exec('DROP TRIGGER fail_cancel');
    await saveAgentInputQueueSnapshot(sid, []);
    await expect(dispatch('event')).rejects.toMatchObject({ code: 'REQUEST_CANCELLED' });
  });
});

it('settles a created handoff refused at the desktop restart fence', async () => {
  const id = '22222222-2222-4222-8222-222222222222';
  const enqueue = vi.fn();
  const h = botTaskDispatchHarness({}, {}, {
    assertSessionNotRestarting, withSendToSessionLock, SessionRestartInProgressError, enqueueSendToSessionMessage: enqueue,
  });
  let releaseRestart!: () => void;
  let enterRestart!: () => void;
  const entered = new Promise<void>(resolve => { enterRestart = resolve; });
  const restarting = withSessionRestartLock(id, () => new Promise<void>(resolve => {
    releaseRestart = resolve;
    enterRestart();
  }));
  await entered;
  let receiptValid = true;
  const validate = vi.fn(async (_peer: string, input: { release?: boolean }) => {
    if (input.release) receiptValid = false;
    return input.release === true || receiptValid;
  });
  const create = vi.fn().mockResolvedValue({ ok: true, targetSessionId: id });
  const handle = createSessionHandoffHandler({
    create, validate,
    send: async params => h.sendToSessionInternal({ ...params }) as Promise<SessionHandoffSendResult>,
  });
  const request = {
    action: 'create', sessionId: id, create: { permissionMode: 'ask' },
    taskActionReceipt: 'desktop-restart-receipt', message: 'First message',
    sender: { sessionId: 'source' },
  };
  try {
    await expect(handle('sender-device', request)).resolves.toMatchObject({ ok: false, errorCode: 'CREATED_NOT_DELIVERED' });
    expect(validate).toHaveBeenCalledWith('sender-device', expect.objectContaining({ release: true }), undefined);
    await expect(handle('sender-device', request)).resolves.toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });
    expect(create).toHaveBeenCalledOnce();
    expect(enqueue).not.toHaveBeenCalled();
  } finally {
    releaseRestart();
    await restarting;
  }
});

it('returns the main-computer guidance across devices before a demoted buddy can accept input', async () => {
  const enqueue = vi.fn();
  const persist = vi.fn();
  const dbChain = { from: () => dbChain, where: () => dbChain,
    limit: async () => [{ role: 'canonical', botId: 'buddy' }] };
  const host = botTaskDispatchHarness({}, {}, {
    getDbClient: () => ({ drizzle: { select: () => dbChain } }),
    isShadowedCompanionSession, isCompanionShadowed: () => true, SHADOWED_COMPANION_INPUT_MESSAGE,
    enqueueSendToSessionMessage: enqueue, persistUserTurnMessage: persist,
  });
  const handle = createSessionHandoffHandler({
    send: params => host.sendToSessionInternal({ ...params }) as Promise<SessionHandoffSendResult>,
    validate: async () => true,
  });
  const send = createRemoteSessionHandoff({
    invoke: async (_device, _channel, [wire]) => ({
      ok: true, result: (wire as { action?: string }).action === 'task-action-capability'
        ? { taskActionVersion: 1 } : await handle('peer', wire),
    }),
    captureAccess: () => () => {},
  });
  expect(await send({ deviceId: 'other', sessionId: 'target' }, {
    message: 'Follow up', sender: async () => ({ sessionId: 'source' }),
  })).toEqual({ ok: false, errorCode: 'HOST_NOT_READY', message: SHADOWED_COMPANION_INPUT_MESSAGE });
  expect(persist).not.toHaveBeenCalled();
  expect(enqueue).not.toHaveBeenCalled();
  expect(host.bootstrapped).toEqual([]);
  expect(host.sentTo).toEqual([]);
});

it('releases the remote follow-up receipt when the real send path fails to read the target model before enqueue', async () => {
  const modelRead = vi.fn(async () => { throw new Error('Fixture model store unavailable'); });
  const enqueue = vi.fn();
  const host = botTaskDispatchHarness({ target: { permissionMode: 'ask', planModeEnabled: false } }, {}, {
    modelChoiceStore: { read: modelRead }, enqueueSendToSessionMessage: enqueue,
  });
  const send = (params: SessionHandoffSendParams) => host.sendToSessionInternal({ ...params }) as Promise<SessionHandoffSendResult>;
  const abandon = vi.fn(async () => {});
  let released = false;
  const handle = createSessionHandoffHandler({ send,
    validate: async (_device, input) => {
      if (input.release) { released = true; return true; }
      return !released;
    },
    sendTaskReturn: (params, guard) => deliverRemotePluginTaskReturn(params, guard, { send, abandon,
      open: async () => ({ clientId: 'plugin-task:fixture', runId: 'fixture', pluginId: 'fixture' }), name: () => undefined }),
  });
  const wire = { sessionId: 'target', taskActionReceipt: 'receipt', message: 'Fixture', sender: { sessionId: 'child' } };
  expect(await handle('peer', wire)).toMatchObject({ ok: false, errorCode: 'HOST_NOT_READY' });
  expect(modelRead).toHaveBeenCalledExactlyOnceWith('target');
  expect(enqueue).not.toHaveBeenCalled();
  expect(abandon).toHaveBeenCalledExactlyOnceWith('fixture');
  expect(released).toBe(true);
  expect(await handle('peer', wire)).toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });
});

it('awaits queue snapshot persistence before acknowledging a plain queued delivery', async () => {
  let release!: () => void;
  const persisted = new Promise<void>(resolve => { release = resolve; });
  const awaitPersistence = vi.fn(() => persisted);
  const enqueue = vi.fn(async () => undefined);
  const h = botTaskDispatchHarness({ child: { permissionMode: 'ask', planModeEnabled: false } }, {}, {
    inputCoordinator: { ensureQueueRestored: async () => {}, shouldQueueNewTurn: () => true },
    captureSessionAgentRequest: async (_sessionId: string, message: string) => ({ message, autoReviewUserText: { kind: 'agent-request' } }),
    enqueueSendToSessionMessage: enqueue,
    awaitAgentInputQueueSnapshotPersistence: awaitPersistence,
  });
  let settled = false;
  const pending = h.sendToSession({ targetSessionId: 'child', message: 'Follow up' }).then(result => {
    settled = true;
    return result;
  });
  await vi.waitFor(() => expect(enqueue).toHaveBeenCalledOnce());
  expect(awaitPersistence).toHaveBeenCalledWith('child');
  expect(settled).toBe(false);
  release();
  await expect(pending).resolves.toMatchObject({ ok: true, wakeKind: 'queued' });
});

it('stamps plugin Host input without a dispatcher task and preserves target permissions', async () => {
  const enqueue = vi.fn(async (_input: Record<string, unknown>) => undefined);
  const h = botTaskDispatchHarness({ child: { permissionMode: 'ask', planModeEnabled: true } }, {}, {
    getPluginHostToolCaller: () => ({ caller: { kind: 'plugin', pluginId: 'dashboard' } }),
    inputCoordinator: { ensureQueueRestored: async () => {}, shouldQueueNewTurn: () => true },
    enqueueSendToSessionMessage: enqueue,
  });
  expect(await h.sendToSession({ targetSessionId: 'child', message: 'Continue the report' })).toMatchObject({ ok: true, wakeKind: 'queued' });
  const queued = enqueue.mock.calls[0]?.[0] as unknown as { sourcePlugin: { pluginId: string }; dispatcherSessionId?: string; dbRow: { permissionMode: string }; autoReviewUserText: unknown };
  expect(queued.sourcePlugin).toEqual({ pluginId: 'dashboard', name: 'Dashboard' });
  expect(queued.dispatcherSessionId).toBeUndefined();
  expect(queued.dbRow.permissionMode).toBe('ask');
  expect(buildMessageSourceNote(messageSourceSenderFromMeta({ sourcePlugin: queued.sourcePlugin }))).toContain('dashboard');
  expect(h.bootstrapped).toEqual([]);
});

it.each(['continue', 'fork'] as const)('preserves stored permissions through plugin %s cold resume', async mode => {
  for (const { permissionMode, planModeEnabled } of [
    { permissionMode: 'ask', planModeEnabled: false },
    { permissionMode: 'auto', planModeEnabled: false },
    { permissionMode: 'ask', planModeEnabled: true },
  ]) {
    const rows: Record<string, { permissionMode: string; planModeEnabled: boolean }> = {
      source: { permissionMode, planModeEnabled },
    };
    const getSessionMeta = async (id: string) => ({ id, agentKind: 'codex' as const,
      workspaceKind: 'project' as const, projectDir: '/fixture/project',
      workDir: '/tmp/fixture/source', model: 'remote-model', providerId: 'remote-only-provider',
      agentDeviceId: 'other-computer', sdkSessionId: `sdk-${id}` });
    const h = botTaskDispatchHarness(rows, {}, {
      maker: { getSession: () => undefined, getSessionMeta },
    });
    const admitLocalSession = vi.fn(async () => { throw new Error('Remote provider is not in the local catalog'); });
    const runner = createGhostAgentTurnRunner({
      readSessionMeta: getSessionMeta,
      admitLocalSession,
      readPluginName: () => 'GitHub',
      send: h.sendToSessionInternal,
      readLatestAssistant: async () => ({ clientId: 'latest-assistant' }),
      forkSessionAtMessage: async () => {
        rows.forked = { ...rows.source!, planModeEnabled: false };
        return { id: 'forked' };
      },
      broadcastSessionCreated: () => {},
    });
    const target = mode === 'continue' ? 'source' : 'forked';
    expect(await runner({ ghostId: 'github', ghostVersion: '1.5.5', sourceSessionId: 'source',
      mode, prompt: 'Create a draft PR', persistedContent: 'Create a draft PR' }))
      .toEqual({ ok: true, sessionId: target, disposition: mode === 'continue' ? 'resumed' : 'forked' });
    expect(admitLocalSession).not.toHaveBeenCalled();
    expect(h.bootstrapped).toHaveLength(1);
    expect(h.bootstrapped[0]).toMatchObject({ id: target, permissionMode, planMode: rows[target]!.planModeEnabled });
    expect(h.bootstrapped[0]).toMatchObject({ workspaceKind: 'project', projectDir: '/fixture/project' });
    expect(h.bootstrapped[0]).not.toHaveProperty('isNewMakerTask');
    expect(h.sentTo).toEqual([{ sessionId: target, planMode: false }]);
  }
});

it.each([
  { agentKind: 'acp' as const, storedEffort: 'xhigh', storedFastMode: true, expectedFastMode: true },
  { agentKind: 'codex' as const, storedEffort: 'xhigh', storedFastMode: true, expectedFastMode: true },
  { agentKind: 'claude-code' as const, storedEffort: 'high', storedFastMode: false, expectedFastMode: false },
])('preserves stored effort and fastMode on $agentKind lazy resume via plugin continue', async ({ agentKind, storedEffort, storedFastMode, expectedFastMode }) => {
  const rows = {
    source: {
      permissionMode: 'bypassPermissions',
      planModeEnabled: false,
      effort: storedEffort,
      fastMode: storedFastMode,
      providerId: agentKind === 'acp' ? 'acp-plugin:_root__cindy-antigravity-acp:agy' : agentKind === 'claude-code' ? 'anthropic' : 'openai',
    },
  };
  const getSessionMeta = async (id: string) => ({
    id,
    agentKind,
    workDir: '/tmp/fixture/source',
    model: agentKind === 'acp' ? 'gemini-4-neon' : agentKind === 'claude-code' ? 'claude-opus-fixture' : 'gpt-6.2-sol',
    providerId: rows.source.providerId,
    agentDeviceId: undefined,
    remoteHostId: undefined,
    sdkSessionId: `sdk-${id}`,
  });
  const h = botTaskDispatchHarness(rows, {}, {
    maker: { getSession: () => undefined, getSessionMeta },
  });
  const runner = createGhostAgentTurnRunner({
    readSessionMeta: getSessionMeta,
    admitLocalSession: async () => undefined,
    readPluginName: () => 'GitHub',
    send: h.sendToSessionInternal,
    readLatestAssistant: async () => undefined,
    forkSessionAtMessage: async () => { throw new Error('Not a fork'); },
    broadcastSessionCreated: () => {},
  });
  expect(await runner({
    ghostId: 'cindy-github',
    ghostVersion: '1.5.5',
    sourceSessionId: 'source',
    mode: 'continue',
    prompt: 'Publish PR',
    persistedContent: 'Publish PR',
  })).toEqual({ ok: true, sessionId: 'source', disposition: 'resumed' });
  expect(h.bootstrapped).toHaveLength(1);
  expect(h.bootstrapped[0]).toMatchObject({
    id: 'source',
    resumeSessionId: 'sdk-source',
    agentKind,
    effort: storedEffort,
    fastMode: expectedFastMode,
  });
});

describe('plugin continuation through production send admission', () => {
  function fixture(live: Record<string, object> = {}, overrides: Record<string, unknown> = {}) {
    const meta = { id: 'source', agentKind: 'codex' as const, workDir: '/tmp/fixture/source',
      model: 'remote-model', providerId: 'remote-only-provider', agentDeviceId: 'other-computer' };
    const row = { permissionMode: 'ask', planModeEnabled: true, providerId: meta.providerId };
    const h = botTaskDispatchHarness({ source: row }, live, {
      maker: { getSession: (id: string) => live[id], getSessionMeta: async () => meta }, ...overrides,
    });
    const admitLocalSession = vi.fn(async () => { throw new Error('Not in local catalog'); });
    const runner = createGhostAgentTurnRunner({
      readSessionMeta: async () => meta, admitLocalSession, readPluginName: () => 'GitHub',
      send: h.sendToSessionInternal, readLatestAssistant: async () => undefined,
      forkSessionAtMessage: async () => { throw new Error('Not a fork'); }, broadcastSessionCreated: () => {},
    });
    const request = { ghostId: 'github', ghostVersion: '1.5.5', sourceSessionId: 'source',
      mode: 'continue' as const, prompt: 'Continue fixture', persistedContent: 'Visible fixture' };
    return { ...h, meta, row, runner, request, admitLocalSession };
  }

  it.each(['restored-queue', 'live-turn'] as const)('queues behind %s without starting a second Agent', async state => {
    const h = fixture(state === 'live-turn' ? { source: { id: 'source', isTurnRunning: () => true } } : {}, {
      inputCoordinator: { ensureQueueRestored: async () => {}, shouldQueueNewTurn: () => state === 'restored-queue' },
    });
    expect(await h.runner(h.request)).toEqual({ ok: true, sessionId: 'source', disposition: 'queued' });
    expect(h.scope.enqueueSendToSessionMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      targetSessionId: 'source', message: h.request.prompt, persistedContent: h.request.persistedContent,
      meta: expect.objectContaining({ providerId: 'remote-only-provider', agentDeviceId: 'other-computer' }),
      dbRow: expect.objectContaining({ permissionMode: 'ask', planModeEnabled: true, providerId: 'remote-only-provider' }),
      sourcePlugin: { pluginId: 'github', name: 'GitHub' },
    }));
    expect(h.bootstrapped).toEqual([]);
    expect(h.sentTo).toEqual([]);
    expect(h.admitLocalSession).not.toHaveBeenCalled();
  });

  it('keeps the live handle and its permission mode for an idle task', async () => {
    const live = { id: 'source', permissionMode: 'ask', isTurnRunning: () => false };
    const h = fixture({ source: live });
    expect(await h.runner(h.request)).toEqual({ ok: true, sessionId: 'source', disposition: 'active' });
    expect(h.bootstrapped).toEqual([]);
    expect(h.sentTo).toEqual([{ sessionId: 'source', planMode: false }]);
    expect(live.permissionMode).toBe('ask');
    expect(h.scope.enqueueSendToSessionMessage).not.toHaveBeenCalled();
  });

  it('returns remote startup failure details without sending or silently rerouting', async () => {
    const ensureRemoteReadyForSessionStart = vi.fn(async () => { throw new Error('Execution computer is offline'); });
    const h = fixture({}, { ensureRemoteReadyForSessionStart });
    expect(await h.runner(h.request)).toEqual({ ok: false, errorCode: 'AGENT_NOT_READY', message: 'Execution computer is offline' });
    expect(ensureRemoteReadyForSessionStart).toHaveBeenCalledExactlyOnceWith({ createOpts: expect.objectContaining({
      id: 'source', providerId: 'remote-only-provider', model: 'remote-model', permissionMode: 'ask', planMode: true,
    }) });
    expect(h.bootstrapped).toEqual([]);
    expect(h.sentTo).toEqual([]);
    expect(h.scope.enqueueSendToSessionMessage).not.toHaveBeenCalled();
    expect(h.admitLocalSession).not.toHaveBeenCalled();
  });
});

it('advances an accepted send_to_session with a dispatcher without touching human-send time', async () => {
  const row = { permissionMode: 'auto', planModeEnabled: false, userSendAt: 123 };
  const current = botTaskDispatchHarness({ child: row }, { child: { id: 'child', agentKind: 'codex' } });
  const result = await current.sendToSessionInternal({ targetSessionId: 'child', message: 'Take over this work', dispatcherSessionId: 'lead' });
  expect(result).toMatchObject({ ok: true });
  expect(current.activity.get('child')).toBeGreaterThan(123);
  expect(row.userSendAt).toBe(123);
});

describe('scheduled session delegation', () => {
  it.each(['never bound', 'unbound', 'bound', 'stale turn', 'missing run', 'wrong run', 'pending'] as const)(
    'queues only with verified schedule provenance (%s)', async state => {
      const records = new Map<string, string>();
      const storage = () => ({
        assertCurrent() {},
        read: async (id: string) => records.get(id) ?? null,
        write: async (id: string, value: string) => { records.set(id, value); },
      });
      const store = new ScheduleReplyOrigins(storage);
      const request = { sessionId: 'original', clientId: 'input' };
      if (state !== 'never bound') {
        await withScheduleReplyOrigin({ targetSessionId: 'original', request }, async () => {
          await (await store.prepare('daily', 'original'))();
        });
        if (state !== 'bound') {
          const commit = await store.prepare('daily', undefined, true);
          if (state !== 'pending') await commit();
        }
      }
      const dispatcherSessionId = state === 'bound' ? 'original' : 'fresh';
      const origin = { kind: 'scheduler', scheduleId: 'daily', runId: state === 'missing run' ? undefined : 'run' };
      let current = true;
      const source = { getCurrentTurnOrigin: () => current ? origin : null };
      const h = botTaskDispatchHarness({ child: { permissionMode: 'ask', planModeEnabled: false } }, {}, {
        inputCoordinator: { ensureQueueRestored: async () => {}, shouldQueueNewTurn: () => true },
        getMakerIfReady: () => ({ getSession: (id: string) => id === dispatcherSessionId ? source : undefined }),
        agentInputCoordinatorHolder: null, readChannelToolScope: () => null, captureRequest: captureAgentRequest,
        scheduleReplyOrigins: new ScheduleReplyOrigins(() => ({
          ...storage(),
          read: async (id: string) => {
            if (state === 'stale turn') current = false;
            return records.get(id) ?? null;
          },
        })),
        getSchedulerIfInitialized: () => ({
          isActiveStandaloneRun: (id: string, run: string, session: string) =>
            id === 'daily' && run === (state === 'wrong run' ? 'other' : 'run') && session === 'fresh' && state !== 'bound',
        }),
        isDeviceLinkInvoke: () => false,
      });
      h.scope.captureSessionAgentRequest = h.captureFromSession;
      const send = h.sendToSession({ targetSessionId: 'child', dispatcherSessionId, message: 'Summary' }, true);
      if (state !== 'never bound' && state !== 'unbound' && state !== 'bound') {
        await expect(send).rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
        expect(h.scope.enqueueSendToSessionMessage).not.toHaveBeenCalled();
        return;
      }
      expect(await send).toMatchObject({ ok: true, wakeKind: 'queued' });
      expect(h.scope.enqueueSendToSessionMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        targetSessionId: 'child',
        autoReviewUserText: { kind: 'agent-request', ...(state === 'bound' ? { request: { ...request, plainBody: true } } : {}) },
      }));
      expect(h.sentTo).toEqual([]);
    });
});

describe('a child task answering its archived dispatcher', () => {
  const PRIOR_ARCHIVED_AT = 1_000;

  function archivedDispatcher(options: {
    enqueue?: () => Promise<void>;
    queued?: ReadonlyArray<Readonly<Record<string, unknown>>>;
    activeQuietArchive?: Readonly<Record<string, unknown>>;
  } = {}) {
    const row = { status: 'archived', archivedAt: PRIOR_ARCHIVED_AT as number | null, permissionMode: 'ask', planModeEnabled: false };
    const order: string[] = [];
    let queueRestored = false;
    const chain = { from: () => chain, innerJoin: () => chain, where: () => chain, limit: async () => [] };
    const enqueue = vi.fn(async (_input: Record<string, unknown>) => {
      order.push(`enqueue:${row.status}`);
      await options.enqueue?.();
    });
    const restore = vi.fn(async () => { order.push('restore'); Object.assign(row, { status: 'active', archivedAt: null }); });
    const rearchive = vi.fn(async (_id: string, _since: number, archivedAt: number | null) => {
      order.push('rearchive');
      Object.assign(row, { status: 'archived', archivedAt });
    });
    const busy = (options.queued?.length ?? 0) > 0 || options.activeQuietArchive !== undefined;
    const h = botTaskDispatchHarness({ dispatcher: row }, {}, {
      getDbClient: () => ({ drizzle: { select: () => chain },
        queryOne: async (_sql: string, params: unknown[]) => params.includes('child') ? { hit: 1 } : undefined }),
      restoreArchivedSessionForSend: restore,
      archiveQuietScheduledTarget: rearchive,
      enqueueSendToSessionMessage: enqueue,
      scheduledModelScope: { restoreBeforeSend: async () => { order.push(`model:${row.status}`); } },
      withSendToSessionLock: async (_id: string, run: () => Promise<unknown>) => {
        try { return await run(); } finally { order.push('unlock'); }
      },
      turnNotificationRegistry: {
        getActiveRecord: () => options.activeQuietArchive ? { quietArchive: options.activeQuietArchive } : undefined,
      },
      inputCoordinator: {
        ensureQueueRestored: async () => { queueRestored = true; },
        shouldQueueNewTurn: () => busy, wakeSession: () => undefined,
        getQueueControlSnapshot: () => ({ pendingQueue: queueRestored ? options.queued ?? [] : [], steeringQueueClientIds: [] }),
      },
      isDeviceLinkInvoke: () => false,
      maker: {
        getSession: (id: string) => id === 'dispatcher' ? undefined : { getStatus: () => 'active' },
        getSessionMeta: async (id: string) => ({ id, agentKind: 'claude-code', workDir: '/fixture', model: 'fixture' }),
      },
      captureSessionAgentRequest: async (_id: string, message: string) => ({ message, autoReviewUserText: { kind: 'agent-request' } }),
    });
    const sendAs = (sender: string) => h.sendToSession({
      targetSessionId: 'dispatcher', dispatcherSessionId: sender, message: 'Review passed',
    }, true);
    return { row, order, enqueue, restore, rearchive, sendAs };
  }

  it('restores the dispatcher before preparing it, then delivers quietly', async () => {
    const h = archivedDispatcher();
    expect(await h.sendAs('child')).toMatchObject({ ok: true, wakeKind: 'queued', restoredFromArchive: true });
    expect(h.order).toEqual(['restore', 'model:active', 'enqueue:active', 'unlock']);
    expect(h.enqueue).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      targetSessionId: 'dispatcher', message: 'Review passed', silent: true,
      quietArchiveOnSilentComplete: {
        startedAtMs: expect.any(Number), createdForSilentDispatch: false, priorArchivedAt: PRIOR_ARCHIVED_AT,
      },
    }));
    expect(h.rearchive).not.toHaveBeenCalled();
  });

  it('still refuses a task the archived one never gave work to', async () => {
    const h = archivedDispatcher();
    expect(await h.sendAs('stranger')).toMatchObject({ ok: false, errorCode: 'ARCHIVED' });
    expect(h.row.status).toBe('archived');
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it('never brings back a deleted dispatcher', async () => {
    const h = archivedDispatcher();
    h.row.status = 'deleted';
    expect(await h.sendAs('child')).toMatchObject({ ok: false, errorCode: 'DELETED' });
    expect(h.restore).not.toHaveBeenCalled();
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it('puts the dispatcher back in the archive when delivery fails after the restore', async () => {
    const h = archivedDispatcher({ enqueue: async () => { throw new Error('authorization expired'); } });
    await expect(h.sendAs('child')).rejects.toThrow('authorization expired');
    expect(h.order.slice(-2)).toEqual(['unlock', 'rearchive']);
    expect(h.row).toMatchObject({ status: 'archived', archivedAt: PRIOR_ARCHIVED_AT });
  });

  it('keeps a second child result quiet while the first, saved before a restart, is still queued', async () => {
    const quietArchive = { startedAtMs: 2_000, createdForSilentDispatch: false, priorArchivedAt: PRIOR_ARCHIVED_AT };
    const h = archivedDispatcher({ queued: [{ clientId: 'first', silent: true, quietArchiveOnSilentComplete: quietArchive }] });
    Object.assign(h.row, { status: 'active', archivedAt: null });
    const sent = await h.sendAs('child');
    expect(sent).toMatchObject({ ok: true, wakeKind: 'queued' });
    expect(sent).not.toHaveProperty('restoredFromArchive');
    expect(h.enqueue).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ silent: true, quietArchiveOnSilentComplete: quietArchive }));
    expect(h.restore).not.toHaveBeenCalled();
  });

  it.each([
    ['queued', { queued: [{ clientId: 'first', silent: true, quietArchiveOnSilentComplete: { startedAtMs: 2_000, createdForSilentDispatch: false, priorArchivedAt: null } }] }],
    ['running', { activeQuietArchive: { startedAtMs: 2_000, createdForSilentDispatch: false, priorArchivedAt: null } }],
  ] as const)('keeps a second child result quiet while the first result of a dispatcher archived without a timestamp is %s', async (_state, options) => {
    const quietArchive = { startedAtMs: 2_000, createdForSilentDispatch: false, priorArchivedAt: null };
    const h = archivedDispatcher(options);
    Object.assign(h.row, { status: 'active', archivedAt: null });
    const sent = await h.sendAs('child');
    expect(sent).toMatchObject({ ok: true, wakeKind: 'queued' });
    expect(sent).not.toHaveProperty('restoredFromArchive');
    expect(h.enqueue).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ silent: true, quietArchiveOnSilentComplete: quietArchive }));
    expect(h.restore).not.toHaveBeenCalled();
  });
});

describe('delivery to a private topic with an unavailable root', () => {
  it('rejects delivery before model, permissions or queue changes', async () => {
    const links = {};
    const dbChain = { from: () => dbChain, where: () => dbChain,
      limit: async () => [{ role: 'thread', botId: 'companion' }] };
    const queryOne = vi.fn(async () => null);
    const db = { drizzle: { select: () => dbChain }, queryOne };
    const sync = vi.fn(async () => undefined);
    const h = botTaskDispatchHarness({ child: { permissionMode: 'ask', planModeEnabled: false } }, {}, {
      getDbClient: () => db, botSessionLinks: links, botDmThreadAuthoritySql: 'private topic authority', syncBotLanePermission: sync,
    });
    expect(await h.sendToSessionInternal({ targetSessionId: 'child', message: 'Reply to failed output', dispatcherSessionId: 'lead' }))
      .toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });
    expect(queryOne).toHaveBeenCalledWith('private topic authority', ['child']);
    expect(sync).not.toHaveBeenCalled();
    expect(h.scope.enqueueSendToSessionMessage).not.toHaveBeenCalled();
    expect(h.sentTo).toEqual([]);
  });
});

describe('private topic delivery ownership between bots', () => {
  function privateTopicHarness() {
    const sqlite = new Database(':memory:');
    sqlite.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, status TEXT, remote_host_id TEXT, cleared_at INTEGER,
        created_at INTEGER DEFAULT 2000, created_by_session TEXT, orca_role TEXT, parent_session_id TEXT,
        forked_at_message_id TEXT, agent_device_id TEXT, permission_mode TEXT DEFAULT 'auto', plan_mode_enabled INTEGER DEFAULT 0,
        agent_kind TEXT DEFAULT 'cc', scheduled_model_baseline TEXT, updated_at INTEGER DEFAULT 0);
      CREATE TABLE schedules (id TEXT PRIMARY KEY, target_session_id TEXT, created_at INTEGER);
      CREATE TABLE schedule_runs (session_id TEXT, schedule_id TEXT REFERENCES schedules(id));
      CREATE TABLE agent_input_queue_snapshots (session_id TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at INTEGER);
      CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, status TEXT, canonical_session_id TEXT);
      CREATE TABLE bot_session_links (id TEXT PRIMARY KEY, bot_id TEXT, session_id TEXT, role TEXT, route_key TEXT, archived_at INTEGER);
      CREATE TABLE messages (id TEXT PRIMARY KEY, client_id TEXT, session_id TEXT, role TEXT, content TEXT, agent_meta TEXT, created_at INTEGER, rewind_at INTEGER);
    `);
    const insertSession = sqlite.prepare('INSERT INTO sessions (id,source,status,remote_host_id,cleared_at) VALUES (?, ?, ?, ?, ?)');
    const insertProfile = sqlite.prepare('INSERT INTO bot_profiles VALUES (?, ?, ?)');
    const insertLink = sqlite.prepare('INSERT INTO bot_session_links VALUES (?, ?, ?, ?, ?, ?)');
    const insertMessage = sqlite.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    const addBot = (botId: string, root: string, anchor: string) => {
      insertSession.run(root, 'bot', 'active', null, null);
      insertProfile.run(botId, 'active', root);
      insertLink.run(`link:${root}`, botId, root, 'canonical', null, null);
      insertMessage.run(anchor, anchor, root, 'assistant', '{"text":"topic"}', null, 1000, null);
    };
    const addThread = (botId: string, root: string, id: string, anchor: string) => {
      insertSession.run(id, 'bot', 'active', null, null);
      insertLink.run(`link:${id}`, botId, id, 'thread', `dm-thread:${root}:${anchor}`, null);
    };
    insertSession.run('task-plain', 'desktop', 'active', null, null);
    addBot('bot-a', 'a-root', 'anchor-a1');
    addBot('bot-b', 'b-root', 'anchor-b1');
    addThread('bot-a', 'a-root', 'a-thread-1', 'anchor-a1');
    addThread('bot-a', 'a-root', 'a-thread-2', 'anchor-a1');
    addThread('bot-b', 'b-root', 'b-thread-1', 'anchor-b1');
    const queryOne = vi.fn(async (sql: string, params: unknown[] = []) =>
      (sqlite.prepare(sql).get(...(params as Array<string | number>))));
    const db = {
      drizzle: drizzle(sqlite), queryOne,
      query: async (sql: string, params: string[]) => sqlite.prepare(sql).all(...params),
      tx: async (name: string, args: unknown) => runWorkerTx(sqlite, { name, args } as never),
    };
    const client = db as unknown as DbClient;
    setCurrentDbClient(client, 'private-topic-owner');
    onTestFinished(() => { clearCurrentDbClient(client); sqlite.close(); });
    const setCreator = (creator: unknown) => sqlite.prepare("UPDATE sessions SET created_by_session = ? WHERE id = 'task-plain'")
      .run(JSON.stringify(creator));
    const sync = vi.fn(async () => undefined);
    const rows = Object.fromEntries(['a-root', 'a-thread-1', 'a-thread-2', 'b-root', 'b-thread-1', 'task-plain']
      .map(id => [id, { permissionMode: 'ask', planModeEnabled: false }]));
    const harness = (runtime?: Session) => {
      const sender = {
        getStatus: () => 'active', remoteHostId: undefined as string | undefined, instanceId: 'first', workDir: '/fixture',
        stablePermissionModeState: { mode: 'auto', generation: 1 }, stablePlanModeState: { enabled: false, generation: 1 },
      };
      const live: Record<string, typeof sender | Session> = { 'task-plain': runtime ?? sender };
      const getSession = (id: string) => live[id] as unknown as Session | undefined;
      const snapshot = resolveGhostFsSessionSnapshot(getSession, 'task-plain', live['task-plain'].instanceId)!;
      const input = { key: 'dispatch-turn', ownerInput: false, automatic: true, accountScoped: true, boundary: 'task-instance',
        dispatcherSessionId: 'a-thread-1' as string | undefined, orcaSenderSessionId: undefined as string | undefined,
        permission: snapshot };
      const authorize = createDesktopTaskActionAuthorizer({
        input: () => ({ ...input }), getSession, confirm: async () => false,
      });
      const h = botTaskDispatchHarness(rows, live, {
        getDbClient: () => db, getCurrentDbClientSnapshot, capturePrivateTopicTaskReturn,
        captureTaskActionSyncGuard, copyTaskActionDeliveryCallbacks, isTaskActionAdmittedByReceiptRoute,
        bindTaskActionInput, buildCreateOptsForQueuedSession: async () => ({ agentKind: 'claude-code', model: 'fixture', workingDir: '/fixture' }),
        botSessionLinks, eq, botDmThreadAuthoritySql, syncBotLanePermission: sync,
        isDeviceLinkInvoke: () => false, sessionQueueOriginForDispatcher, captureTaskActionDeliveryGuard,
        captureSessionAgentRequest: async (_id: string, message: string) => ({ message, autoReviewUserText: { kind: 'agent-request' } }),
      });
      const topicBoundary = vi.fn<() => number | null>(() => null);
      Object.assign(h.scope.inputCoordinator as object, { getClearBoundaryMs: topicBoundary });
      const queued = () => {
        const enqueue = vi.mocked(h.scope.enqueueSendToSessionMessage as unknown as ((input: {
          authorizationGuard: { validate(): Promise<void> };
          taskActionDeliveryGuard: TaskActionDeliveryGuard;
        }) => Promise<void>));
        return enqueue.mock.calls[0][0];
      };
      const reply = async (targetSessionId: string, message: string, done = false, extra: Record<string, unknown> = {}) => {
        const dispatcherSessionId = 'task-plain';
        const decision = await authorize({ sessionId: dispatcherSessionId, server: 'cindy_helper', tool: 'send_to_session',
          args: { target_session_id: targetSessionId, message, ...(done ? { receipt_status: 'done' } : {}) } });
        if (!decision.ok) return decision;
        if (!decision.run) throw new Error('Expected authorized session tool');
        return decision.run(() => h.sendToSession({ targetSessionId, dispatcherSessionId, message, ...extra }, true));
      };
      return { ...h, input, topicBoundary, sender, live, queued, deliveryGuard: () => queued().authorizationGuard, reply };
    };
    return { sqlite, db, sync, harness, setCreator };
  }

  it('queues each receipt once for the private topic that dispatched the active task input', async () => {
    const h = privateTopicHarness().harness();
    for (const message of ['progress', 'result', 'done']) {
      expect(await h.reply('a-thread-1', message, message === 'done')).toMatchObject({ ok: true, wakeKind: 'queued' });
      expect(h.scope.enqueueSendToSessionMessage).toHaveBeenLastCalledWith(expect.objectContaining({
        targetSessionId: 'a-thread-1', message,
        origin: expect.objectContaining({ kind: 'session', senderSessionId: 'task-plain',
          dispatchReceipt: message === 'done' ? { status: 'done' } : {} }),
      }));
    }
    expect(h.scope.enqueueSendToSessionMessage).toHaveBeenCalledTimes(3);
    expect(h.sentTo).toEqual([]);
  });

  const directCreator = { kind: 'session', sessionId: 'a-thread-1' };

  it('admits a local lead woken by a worker after restart with a remote model, without granting receipt privileges', async () => {
    const { sqlite, setCreator, harness } = privateTopicHarness();
    setCreator(directCreator);
    sqlite.exec("UPDATE sessions SET orca_role = 'lead', agent_device_id = 'provider' WHERE id = 'task-plain'");
    const h = harness();
    h.input.dispatcherSessionId = undefined;
    h.input.orcaSenderSessionId = 'worker';
    h.input.permission.planModeEnabled = true;
    expect(await h.reply('a-thread-1', 'result')).toMatchObject({ ok: false });
    h.input.permission.planModeEnabled = false;
    expect(await h.reply('a-thread-1', 'done', true)).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    for (let n = 0; n < 2; n++) {
      expect(await h.reply('a-thread-1', 'result')).toMatchObject({ ok: true, wakeKind: 'queued' });
    }
    expect(h.scope.enqueueSendToSessionMessage).toHaveBeenCalledTimes(2);
    expect(h.queued()).toMatchObject({ origin: { kind: 'session', senderSessionId: 'task-plain' } });
    expect(h.queued()).not.toHaveProperty('origin.dispatchReceipt');
  });

  it('checks a user-initiated return after restart without granting the receipt route', async () => {
    const { harness, setCreator } = privateTopicHarness();
    setCreator(directCreator);
    const h = harness();
    h.input.dispatcherSessionId = undefined;
    h.input.automatic = false;
    h.input.ownerInput = true;
    expect(await h.reply('a-thread-1', 'later')).toMatchObject({ ok: true, wakeKind: 'queued' });
    expect(h.queued()).not.toHaveProperty('origin.dispatchReceipt');
    expect(await h.reply('a-thread-1', 'done', true)).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    expect(h.scope.enqueueSendToSessionMessage).toHaveBeenCalledOnce();
  });

  it('allows a legacy task only on the dispatch turn and rejects message history as evidence later', async () => {
    const { sqlite, harness } = privateTopicHarness();
    const h = harness();
    expect(await h.reply('a-thread-1', 'result')).toMatchObject({ ok: true });
    sqlite.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run('m', 'm', 'task-plain', 'user', 'request', JSON.stringify({ origin: { kind: 'session', senderSessionId: 'a-thread-1' } }), 2100, null);
    h.input.dispatcherSessionId = undefined;
    expect(await h.reply('a-thread-1', 'later')).toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });
    expect(h.scope.enqueueSendToSessionMessage).toHaveBeenCalledOnce();
  });

  it('rejects a pre-clear schedule firing into a new task after the topic was cleared', async () => {
    const { sqlite, setCreator, harness } = privateTopicHarness();
    setCreator(directCreator);
    sqlite.exec(`
      INSERT INTO schedules VALUES ('scheduled', NULL, 1200);
      UPDATE sessions SET cleared_at = 1500 WHERE id = 'a-thread-1';
      UPDATE sessions SET created_at = 2000 WHERE id = 'task-plain';
      INSERT INTO schedule_runs VALUES ('task-plain', 'scheduled');
    `);
    const h = harness();
    h.input.dispatcherSessionId = undefined;
    expect(await h.reply('a-thread-1', 'scheduled result')).toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });
    expect(h.scope.enqueueSendToSessionMessage).not.toHaveBeenCalled();
  });

  it.each([
    { ...directCreator, kind: 'plugin' }, { ...directCreator, deviceId: 'remote' },
    { ...directCreator, botId: 'bot-b' }, { ...directCreator, sessionId: ' a-thread-1 ' },
    { ...directCreator, sessionId: 'a-thread-2' }, { ...directCreator, sessionId: 'b-thread-1' },
    { ...directCreator, sessionId: 'intermediate-task' },
  ])('denies an indirect or invalid creator %j after the dispatch turn', async creator => {
    const { setCreator, harness } = privateTopicHarness();
    setCreator(creator);
    const h = harness();
    h.input.dispatcherSessionId = undefined;
    expect(await h.reply('a-thread-1', 'result')).toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });
    expect(h.scope.enqueueSendToSessionMessage).not.toHaveBeenCalled();
  });

  it('requires a local session tool and original task authorization even with a matching creator', async () => {
    const { setCreator, harness } = privateTopicHarness();
    setCreator(directCreator);
    const h = harness();
    const request = { targetSessionId: 'a-thread-1', dispatcherSessionId: 'task-plain', message: 'result' };
    expect(await h.sendToSession(request, true)).toMatchObject({ ok: false });
    for (const extra of [{ origin: { kind: 'session', senderSessionId: 'a-thread-1' } }, { sourcePlugin: { pluginId: 'fake' } }]) {
      expect(await h.reply('a-thread-1', 'result', false, extra)).toMatchObject({ ok: false });
    }
    h.sender.remoteHostId = 'remote';
    expect(await h.reply('a-thread-1', 'result')).toMatchObject({ ok: false });
    h.sender.remoteHostId = undefined;
    Object.assign(h.sender, { getCurrentTurnOrigin: () => ({ kind: 'scheduler' }) });
    expect(await h.reply('a-thread-1', 'result')).toMatchObject({ ok: false });
    expect(h.scope.enqueueSendToSessionMessage).not.toHaveBeenCalled();
  });

  it.each([
    "UPDATE sessions SET parent_session_id = 'a-thread-1' WHERE id = 'task-plain'",
    "UPDATE sessions SET forked_at_message_id = 'm' WHERE id = 'task-plain'",
    "UPDATE sessions SET orca_role = 'worker' WHERE id = 'task-plain'",
    "UPDATE sessions SET source = 'scheduler' WHERE id = 'task-plain'",
    "UPDATE sessions SET source = 'plugin' WHERE id = 'task-plain'",
    "UPDATE sessions SET remote_host_id = 'remote' WHERE id = 'task-plain'",
    "UPDATE sessions SET status = 'archived' WHERE id = 'task-plain'",
    "UPDATE sessions SET cleared_at = 2000 WHERE id = 'a-thread-1'",
    "UPDATE sessions SET status = 'archived' WHERE id = 'a-thread-1'",
    "INSERT INTO schedules VALUES ('scheduled', 'task-plain', 1200)",
    "INSERT INTO schedule_runs (session_id) VALUES ('task-plain')",
  ])('blocks even an exact current receipt after %s', async mutation => {
    const { sqlite, setCreator, harness } = privateTopicHarness();
    setCreator(directCreator);
    sqlite.exec(mutation);
    const h = harness();
    expect(await h.reply('a-thread-1', 'result')).toMatchObject({ ok: false });
    expect(h.scope.enqueueSendToSessionMessage).not.toHaveBeenCalled();
  });

  it.each([
    "UPDATE sessions SET permission_mode = 'plan' WHERE id = 'task-plain'",
    "UPDATE sessions SET plan_mode_enabled = 1 WHERE id = 'task-plain'",
    "UPDATE sessions SET cleared_at = 2200 WHERE id = 'task-plain'",
    "UPDATE sessions SET cleared_at = 2200 WHERE id = 'a-thread-1'",
    "UPDATE sessions SET status = 'archived' WHERE id = 'a-thread-1'",
    "UPDATE sessions SET status = 'deleted' WHERE id = 'task-plain'",
    "UPDATE bot_profiles SET status = 'paused' WHERE id = 'bot-a'",
    "UPDATE messages SET rewind_at = 2200 WHERE id = 'anchor-a1'",
    "UPDATE bot_session_links SET id = 'replacement' WHERE session_id = 'a-thread-1'",
    "UPDATE sessions SET created_by_session = NULL WHERE id = 'task-plain'",
    "INSERT INTO schedules VALUES ('scheduled', 'task-plain', 1200)",
  ])('rechecks the original authority before enqueue and delivery after %s', async mutation => {
    const { sqlite, setCreator, harness } = privateTopicHarness();
    setCreator(directCreator);
    const h = harness();
    h.input.dispatcherSessionId = undefined;
    expect(await h.reply('a-thread-1', 'result')).toMatchObject({ ok: true });
    sqlite.exec(mutation);
    await expect(h.deliveryGuard().validate()).rejects.toThrow('TASK_ACTION_AUTHORIZATION_EXPIRED');
    await expect(h.queued().taskActionDeliveryGuard()).rejects.toThrow('TASK_ACTION_AUTHORIZATION_EXPIRED');
  });

  it.each(['closed', 'archived', 'replaced', 'permission', 'plan', 'stored-plan'] as const)(
    'rechecks a queued private return after the sender runtime changes: %s', async change => {
      const { sqlite, harness, setCreator } = privateTopicHarness();
      setCreator(directCreator);
      const h = harness();
      h.input.dispatcherSessionId = undefined;
      expect(await h.reply('a-thread-1', 'result')).toMatchObject({ ok: true });
      const item = await h.buildQueuedItem(h.queued());
      if (change === 'closed' || change === 'archived' || change === 'stored-plan') {
        delete h.live['task-plain'];
        if (change === 'archived') sqlite.exec("UPDATE sessions SET status = 'archived' WHERE id = 'task-plain'");
        if (change === 'stored-plan') sqlite.exec("UPDATE sessions SET permission_mode = 'plan' WHERE id = 'task-plain'");
      } else {
        h.live['task-plain'] = {
          ...h.sender, instanceId: 'replacement',
          stablePermissionModeState: { mode: change === 'permission' ? 'ask' : 'auto', generation: 2 },
          stablePlanModeState: { enabled: change === 'plan', generation: 2 },
        };
      }
      expect(h.input.permission.isCurrent!()).toBe(false);
      const deliver = vi.fn();
      const attempt = taskActionInputGuard('a-thread-1', item)!().then(deliver);
      if (change === 'closed' || change === 'archived' || change === 'replaced') {
        await attempt;
        expect(deliver).toHaveBeenCalledOnce();
      } else {
        await expect(attempt).rejects.toThrow('TASK_ACTION_AUTHORIZATION_EXPIRED');
        expect(deliver).not.toHaveBeenCalled();
      }
    },
  );

  function startSender(state: string) {
    const finish = Promise.withResolvers<void>();
    const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return logger; } };
    let plan = false;
    const session = new Session({
      id: 'task-plain', agentKind: 'claude-code', workDir: '/fixture', permissionMode: 'auto', logger,
      capabilities: { planMode: { supported: true }, permissionModes: [{ id: 'auto' }, { id: 'ask' }], setPermissionModeMidSession: { supported: true } } as never,
      handle: {
        async *events() { await finish.promise; },
        getPlanMode: () => plan, async setPlanMode(enabled: boolean) { plan = enabled; },
        async setPermissionMode() {}, setInteractionResolver() {},
        abort: () => finish.promise,
        async close() {
          if (state === 'error') throw new Error('close failed');
          await finish.promise;
        },
      } as unknown as AgentSessionHandle,
    });
    return { session, finish, logger };
  }

  it.each(['closing', 'aborting', 'error', 'closed', 'replaced'].flatMap(state => [
    { state, change: 'permission' }, { state, change: 'plan' },
  ]))('rechecks a queued return after a $change change when the sender is $state', async ({ state, change }) => {
    const { harness, setCreator } = privateTopicHarness();
    setCreator(directCreator);
    const { session, finish } = startSender(state);
    const enqueue = async (receipt = false) => {
      const h = harness(session);
      session.onStatusChange(status => {
        if (status !== 'closed') return;
        if (state === 'replaced') h.live['task-plain'] = { ...h.sender, instanceId: 'next' };
        else delete h.live['task-plain'];
      });
      if (!receipt) h.input.dispatcherSessionId = undefined;
      expect(await h.reply('a-thread-1', 'result')).toMatchObject({ ok: true });
      const deliver = taskActionInputGuard('a-thread-1', await h.buildQueuedItem(h.queued()))!;
      return { deliver, admission: h.deliveryGuard() };
    };
    const revoked = await enqueue();
    if (change === 'permission') {
      await session.setPermissionMode('ask');
      await session.setPermissionMode('auto');
    } else {
      await session.setPlanMode(true);
      await session.setPlanMode(false);
    }
    const admitted = await enqueue(true);
    const stopping = state === 'aborting' ? session.abort() : session.close();
    try {
      if (state === 'error') await expect(stopping).rejects.toThrow('close failed');
      if (state === 'closed' || state === 'replaced') {
        finish.resolve();
        await stopping;
        expect(session.getStatus()).toBe('closed');
      } else {
        expect(session.getStatus()).toBe(state === 'closing' ? 'active' : state);
      }
      expect(session.stablePermissionModeState).toBeNull();
      await expect(revoked.deliver()).rejects.toThrow('TASK_ACTION_AUTHORIZATION_EXPIRED');
      await expect(admitted.admission.validate()).rejects.toThrow('TASK_ACTION_AUTHORIZATION_EXPIRED');
      await expect(admitted.deliver()).resolves.toBeUndefined();
    } finally {
      finish.resolve();
      await stopping.catch(() => undefined);
      if (state === 'aborting') await session.close();
    }
  });

  it.each(['unloaded', 'replaced'].flatMap(state => [
    { state, change: 'permission' }, { state, change: 'plan' }, { state, change: 'IM permission' },
  ]))('invalidates queued private returns on $change settings after sender is $state', async ({ state, change }) => {
    const { sqlite, db, harness, setCreator } = privateTopicHarness();
    setCreator(directCreator);
    const id = 'task-plain';
    const topic = 'a-thread-1';
    const original = startSender(state);
    const h = harness(original.session);
    if (change === 'permission') h.input.dispatcherSessionId = undefined;
    expect(await h.reply(topic, 'result')).toMatchObject({ ok: true });
    const deliver = taskActionInputGuard(topic, await h.buildQueuedItem(h.queued()))!;
    original.finish.resolve();
    await original.session.close();
    delete h.live[id];
    const replacement = state === 'replaced' ? startSender(state) : undefined;
    if (replacement) {
      h.live[id] = replacement.session;
      onTestFinished(async () => {
        replacement.finish.resolve();
        await replacement.session.close();
      });
    }
    const ports = {
      maker: { getSession: (key: string) => key === id ? replacement?.session : undefined },
      assertPermissionSettingsEditable: async () => {}, markRemoteSettingPersistedInsideHandler() {},
      log: original.logger, broadcastSessionPatched() {}, syncBotLinkedLanePermissions: async () => {},
      onBotPermissionChanged() {},
    };
    const setPlan = createSetSessionPlanMode({ ...ports, persistSessionFields: async (key, patch) => {
      sqlite.prepare('UPDATE sessions SET plan_mode_enabled = ? WHERE id = ?').run(Number(patch.planModeEnabled), key);
    } });
    const setPermission = createSetSessionPermissionMode({
      commitSessionPermissionMode: (key, mode, remote) => commitSessionPermissionModeWith(ports, key, mode, remote),
    });
    const setFromIm = (key: string, mode: 'ask' | 'auto' | 'bypassPermissions') => changeSessionPermissionMode({
      sessionId: key, mode,
      modes: [{ id: 'auto', displayName: 'Auto' }, { id: 'ask', displayName: 'Ask' },
        { id: 'bypassPermissions', displayName: 'Full access' }],
      readPreviousMode: () => readPermissionMode(key),
      getLiveSession: () => ports.maker.getSession(key) ?? null,
      persist: value => updatePermissionMode(key, value),
    });
    const update = async (key: string, changed: boolean) => {
      if (change === 'plan') return setPlan(key, changed);
      const mode = changed ? 'ask' : 'auto';
      if (change === 'permission') return setPermission(key, mode);
      expect(await setFromIm(key, mode)).toMatchObject({ kind: 'changed' });
    };
    sqlite.exec("INSERT INTO sessions (id,source,status) VALUES ('other','desktop','active')");
    await update('other', true);
    await update(id, false);
    if (change === 'IM permission')
      expect(await setFromIm(id, 'bypassPermissions')).toMatchObject({ kind: 'confirmation-required' });
    await expect(deliver()).resolves.toBeUndefined();
    const read = db.queryOne.getMockImplementation()!;
    db.queryOne.mockImplementationOnce(async (sql, params) => {
      const row = await read(sql, params);
      await update(id, true);
      await update(id, false);
      return row;
    });
    await expect(deliver()).rejects.toThrow('TASK_ACTION_AUTHORIZATION_EXPIRED');
    const fresh = harness(replacement?.session);
    expect(await fresh.reply(topic, 'new result')).toMatchObject({ ok: true });
    await expect(fresh.queued().taskActionDeliveryGuard()).resolves.toBeUndefined();
    await expect(deliver()).rejects.toThrow('TASK_ACTION_AUTHORIZATION_EXPIRED');
  });

  it.each(['permission', 'plan'] as const)('rejects a %s change during the queued private topic binding read', async change => {
    const { db, harness, setCreator } = privateTopicHarness();
    setCreator(directCreator);
    const h = harness();
    if (change === 'permission') h.input.dispatcherSessionId = undefined;
    expect(await h.reply('a-thread-1', 'result')).toMatchObject({ ok: true });
    const item = await h.buildQueuedItem(h.queued());
    const read = db.queryOne.getMockImplementation()!;
    db.queryOne.mockImplementationOnce(async (sql, params) => {
      const row = await read(sql, params);
      if (change === 'permission') h.sender.stablePermissionModeState = { mode: 'ask', generation: 2 };
      else h.sender.stablePlanModeState = { enabled: true, generation: 2 };
      return row;
    });
    await expect(taskActionInputGuard('a-thread-1', item)!()).rejects.toThrow('TASK_ACTION_AUTHORIZATION_EXPIRED');
    expect(h.input.permission.isCurrent!()).toBe(false);
  });

  it.each([true, false])('drops a queued return when runtime permission expires (receipt: %s)', async receipt => {
    const { harness, setCreator } = privateTopicHarness();
    setCreator(directCreator);
    const h = harness();
    if (!receipt) h.input.dispatcherSessionId = undefined;
    let allowed = true;
    h.input.permission.isCurrent = () => allowed;
    expect(await h.reply('a-thread-1', 'result')).toMatchObject({ ok: true });
    const item = await h.buildQueuedItem(h.queued());
    allowed = false;
    await expect(taskActionInputGuard('a-thread-1', item)!()).rejects.toThrow('TASK_ACTION_AUTHORIZATION_EXPIRED');
  });

  it('binds to the account and in-memory topic clear boundary', async () => {
    const { harness, db } = privateTopicHarness();
    const h = harness();
    expect(await h.reply('a-thread-1', 'result')).toMatchObject({ ok: true });
    h.topicBoundary.mockReturnValue(2100);
    await expect(h.queued().taskActionDeliveryGuard()).rejects.toThrow('TASK_ACTION_AUTHORIZATION_EXPIRED');
    expect(await h.reply('a-thread-1', 'late')).toMatchObject({ ok: false });
    h.topicBoundary.mockReturnValue(null);
    setCurrentDbClient(db as unknown as DbClient, 'other-owner');
    await expect(h.queued().taskActionDeliveryGuard()).rejects.toThrow('TASK_ACTION_AUTHORIZATION_EXPIRED');
  });

  it('preserves an admitted queued reply after turn completion but refuses replay without its live proof', async () => {
    const { harness, setCreator } = privateTopicHarness();
    setCreator(directCreator);
    const h = harness();
    const target = 'a-thread-1';
    expect(await h.reply(target, 'result')).toMatchObject({ ok: true });
    const item = await h.buildQueuedItem(h.queued());
    h.input.key = 'next-turn';
    await expect(h.deliveryGuard().validate()).rejects.toThrow('TASK_ACTION_AUTHORIZATION_EXPIRED');
    await expect(taskActionInputGuard(target, item)!()).resolves.toBeUndefined();
    expect(readPersistedLocalTaskActionAuth(target, item)).toBeUndefined();
    await saveAgentInputQueueSnapshot(target, [item]);
    const { items } = await loadAgentInputQueueSnapshotState(target);
    expect(items).toHaveLength(1);
    await expect(taskActionInputGuard(target, items[0])!()).rejects.toThrow('TASK_ACTION_AUTHORIZATION_REQUIRED');
    const next = harness();
    next.input.dispatcherSessionId = undefined;
    expect(await next.reply(target, 'new result')).toMatchObject({ ok: true, wakeKind: 'queued' });
  });

  it.each(['a-thread-2', 'b-thread-1'])('denies a dispatched task access to a different topic %s', async target => {
    const h = privateTopicHarness().harness();
    expect(await h.reply(target, 'a-thread-1 sent me')).toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });
    expect(h.scope.enqueueSendToSessionMessage).not.toHaveBeenCalled();
  });

  it.each([
    ['another bot canonical chat', 'a-root'],
    ['another bot private topic', 'a-thread-1'],
    ['a plain task', 'task-plain'],
  ])('rejects delivery from %s into a bot private topic without queue or model changes', async (_label, dispatcherSessionId) => {
    const { harness, db, sync } = privateTopicHarness();
    const h = harness();
    expect(await h.sendToSessionInternal({ targetSessionId: 'b-thread-1', message: 'Cross-bot delivery',
      dispatcherSessionId })).toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });
    expect(db.queryOne).toHaveBeenCalledWith(botDmThreadAuthoritySql, ['b-thread-1']);
    expect(db.queryOne).toHaveBeenCalledWith(botDmThreadAuthoritySql, [dispatcherSessionId]);
    expect(sync).not.toHaveBeenCalled();
    expect(h.scope.enqueueSendToSessionMessage).not.toHaveBeenCalled();
    expect(h.sentTo).toEqual([]);
    expect(h.bootstrapped).toEqual([]);
  });

  it.each([
    ['its canonical chat', 'a-root', 'a-thread-1'],
    ['a sibling private topic', 'a-thread-1', 'a-thread-2'],
    ['itself', 'a-thread-2', 'a-thread-2'],
  ])('keeps delivery from the same bot %s into its own topic', async (_label, dispatcherSessionId, targetSessionId) => {
    const { harness, sync } = privateTopicHarness();
    const h = harness();
    const result = await h.sendToSessionInternal({ targetSessionId, message: 'Same bot delivery', dispatcherSessionId });
    expect(result).toMatchObject({ ok: true, targetSessionId, wakeKind: 'queued' });
    expect(sync).toHaveBeenCalledWith(targetSessionId);
    expect(h.scope.enqueueSendToSessionMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      targetSessionId, authorizationGuard: expect.objectContaining({ validate: expect.any(Function) }),
    }));
    await expect(h.deliveryGuard().validate()).resolves.toBeUndefined();
  });

  it('keeps target-only delivery for internal continuations without a dispatcher', async () => {
    const { harness } = privateTopicHarness();
    const h = harness();
    expect(await h.sendToSessionInternal({ targetSessionId: 'b-thread-1', message: 'Task move continuation' }))
      .toMatchObject({ ok: true, targetSessionId: 'b-thread-1', wakeKind: 'queued' });
  });

  it('rejects queue acceptance when the topic anchor or root changes after verification', async () => {
    const { harness, sqlite } = privateTopicHarness();
    const h = harness();
    expect(await h.sendToSessionInternal({ targetSessionId: 'a-thread-2', message: 'Same bot delivery',
      dispatcherSessionId: 'a-thread-1' })).toMatchObject({ ok: true, wakeKind: 'queued' });
    const guard = h.deliveryGuard();
    sqlite.prepare('UPDATE messages SET rewind_at = ? WHERE id = ?').run(1500, 'anchor-a1');
    await expect(guard.validate()).rejects.toThrow('Private topic authority changed before delivery');
    sqlite.prepare('UPDATE messages SET rewind_at = NULL WHERE id = ?').run('anchor-a1');
    await expect(guard.validate()).resolves.toBeUndefined();
    sqlite.prepare('UPDATE sessions SET cleared_at = ? WHERE id = ?').run(2000, 'a-root');
    await expect(guard.validate()).rejects.toThrow('Private topic authority changed before delivery');
  });
});

describe('external handoff to hidden group lanes', () => {
  it('queues a verified card task return through the session tool without inheriting owner claims', async () => {
    const guard = { validate: vi.fn(async () => undefined), assertCurrent: vi.fn() };
    const captureTaskReturn = vi.fn(() => guard);
    const source = { getStatus: () => 'active', remoteHostId: undefined };
    const links = {};
    let table: unknown;
    const dbChain = { from: (value: unknown) => { table = value; return dbChain; }, where: () => dbChain,
      limit: async () => table === links ? [{ role: 'group', botId: 'companion' }] : [] };
    const h = botTaskDispatchHarness({ child: { permissionMode: 'ask', planModeEnabled: false } }, {}, {
      getDbClient: () => ({ drizzle: { select: () => dbChain } }), botSessionLinks: links,
      botGroupChatServiceHolder: { captureTaskReturn },
      sessionQueueOriginForDispatcher,
      readSenderIdentity: async () => ({ dispatcherSessionTitle: 'Card task', dispatcherMessageClientId: 'child-turn' }),
      isDeviceLinkInvoke: () => false,
      maker: { getSession: (id: string) => id === 'source' ? source : undefined,
        getSessionMeta: async () => ({ id: 'child', agentKind: 'codex' }) },
      captureSessionAgentRequest: async () => ({ message: 'Finished', autoReviewUserText: { kind: 'agent-request',
        request: { sessionId: 'owner', clientId: 'owner-request', delegatedText: 'Deploy' } } }),
      withPluginTaskService: async () => undefined,
    });
    expect(await h.sendToSession({ targetSessionId: 'child', dispatcherSessionId: 'source', message: 'Finished' }, true))
      .toMatchObject({ ok: true, wakeKind: 'queued' });
    expect(captureTaskReturn).toHaveBeenCalledWith('source', 'child', 'companion');
    expect(guard.validate).toHaveBeenCalled();
    expect(h.scope.enqueueSendToSessionMessage).toHaveBeenCalledWith(expect.objectContaining({
      targetSessionId: 'child', authorizationGuard: expect.any(Object),
      autoReviewUserText: { kind: 'agent-request' },
      origin: { kind: 'session', senderSessionId: 'source', senderSessionTitle: 'Card task', senderMessageClientId: 'child-turn', displayText: 'Finished' },
    }));
    expect(h.sentTo).toEqual([]);
  });

  it.each(['unrelated', 'revoked', 'source-replaced', 'explicit-origin', 'remote-source', 'not-session-tool'] as const)
  ('keeps the group gate closed for %s returns', async mode => {
    let sourceCurrent = true;
    const source = { getStatus: () => 'active', remoteHostId: mode === 'remote-source' ? 'remote' : undefined };
    const proof = { assertCurrent: vi.fn(), validate: vi.fn(async () => {
      if (mode === 'source-replaced') sourceCurrent = false;
      if (mode === 'revoked') throw new Error('revoked');
    }) };
    const links = {};
    let table: unknown;
    const dbChain = { from: (value: unknown) => { table = value; return dbChain; }, where: () => dbChain,
      limit: async () => table === links ? [{ role: 'group', botId: 'companion' }] : [] };
    const h = botTaskDispatchHarness({ child: { permissionMode: 'ask', planModeEnabled: false } }, {}, {
      getDbClient: () => ({ drizzle: { select: () => dbChain } }), botSessionLinks: links,
      botGroupChatServiceHolder: { captureTaskReturn: () => mode === 'unrelated' ? null : proof },
      isDeviceLinkInvoke: () => false,
      maker: { getSession: (id: string) => id === 'source' && sourceCurrent ? source : undefined,
        getSessionMeta: async () => ({ id: 'child', agentKind: 'codex' }) },
      captureSessionAgentRequest: async () => ({ message: 'Finished', autoReviewUserText: { kind: 'agent-request' } }),
      withPluginTaskService: async () => undefined,
    });
    expect(await h.sendToSession({ targetSessionId: 'child', dispatcherSessionId: 'source', message: 'Finished',
      ...(mode === 'explicit-origin' ? { origin: { kind: 'session', senderSessionId: 'owner' } } : {}) },
      mode === 'not-session-tool' ? undefined : true)).toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });
    expect(h.scope.enqueueSendToSessionMessage).not.toHaveBeenCalled();
    expect(h.sentTo).toEqual([]);
    expect(h.bootstrapped).toEqual([]);
  });

  function groupHarness(live: boolean, overrides: Record<string, unknown> = {}) {
    const sync = vi.fn(async () => undefined);
    const persist = vi.fn(async () => undefined);
    const accepted = vi.fn();
    const links = {};
    let table: unknown;
    const dbChain = { from: (value: unknown) => { table = value; return dbChain; }, where: () => dbChain,
      limit: async () => table === links ? [{ role: 'group', botId: 'companion' }] : [] };
    const h = botTaskDispatchHarness({ child: { permissionMode: 'auto', planModeEnabled: false } },
      live ? { child: { id: 'child', agentKind: 'codex' } } : {}, {
        getDbClient: () => ({ drizzle: { select: () => dbChain } }),
        botSessionLinks: links,
        syncBotLanePermission: sync, persistUserTurnMessage: persist, ...overrides,
      });
    return { ...h, sync, persist, accepted };
  }

  it.each(['cold', 'live', 'queued'] as const)('rejects %s external delivery before changing the target', async (path) => {
    const h = groupHarness(path === 'live');
    const result = await h.sendToSessionInternal({ targetSessionId: 'child', message: 'Forward this into the group',
      dispatcherSessionId: 'lead', clientId: path === 'queued' ? 'bot-group:forged' : 'external-input',
      forceQueue: path === 'queued', onAccepted: h.accepted });
    expect(result).toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY',
      message: expect.stringMatching(/group.*not.*delivered/i) });
    expect(h.sync).not.toHaveBeenCalled();
    expect(h.persist).not.toHaveBeenCalled();
    expect(h.accepted).not.toHaveBeenCalled();
    expect(h.scope.enqueueSendToSessionMessage).not.toHaveBeenCalled();
    expect(h.bootstrapped).toEqual([]);
    expect(h.sentTo).toEqual([]);
    expect(h.activity.size).toBe(0);
  });

  it('preserves managed group delivery through the real group dispatcher', async () => {
    const h = groupHarness(false);
    expect(await h.groupDispatch({ targetSessionId: 'child', message: 'Managed group turn',
      clientId: 'bot-group:managed-turn', onAccepted: h.accepted }))
      .toMatchObject({ ok: true, wakeKind: 'queued', queuedMessageId: 'bot-group:managed-turn' });
    expect(h.scope.enqueueSendToSessionMessage).toHaveBeenCalledWith(expect.objectContaining({
      targetSessionId: 'child', clientId: 'bot-group:managed-turn', message: 'Managed group turn',
    }));
  });

  it('delivers messages to a plugin-engine task like any task, keeping the group-lane rule', async () => {
    const maker = { getSession: () => undefined, getSessionMeta: async () => ({ id: 'child', agentKind: 'acp' }) };
    const h = groupHarness(false, { maker });
    const input = { targetSessionId: 'child', message: 'Reply to the group', clientId: 'bot-group:managed-turn' };
    expect(await h.sendToSessionInternal(input)).toMatchObject({ ok: false, message: expect.stringMatching(/group.*not.*delivered/i) });
    expect(await h.groupDispatch(input)).toMatchObject({ ok: true, wakeKind: 'queued', queuedMessageId: input.clientId });

    const ordinary = botTaskDispatchHarness({ child: { permissionMode: 'ask', planModeEnabled: false } }, {}, { maker });
    expect(await ordinary.groupDispatch(input)).toMatchObject({ ok: true, agentKind: 'acp', wakeKind: 'queued' });
    expect(await ordinary.sendToSessionInternal({ ...input, groupAssistantTask: true }))
      .toMatchObject({ ok: true, agentKind: 'acp', wakeKind: 'queued' });
    expect(ordinary.scope.enqueueSendToSessionMessage).toHaveBeenCalledTimes(2);
  });

  it.each(['selected', 'unselected', 'deleted', 'resolve-error', 'disabled', 'unavailable-share'] as const)('opens a group task with a %s route before announcing it', async mode => {
    const owner = { dataOwnerId: 'user', ownerGeneration: 1 };
    const route = { harness: 'codex', providerId: 'infra', model: 'infra/gpt', effort: '', fastMode: false,
      ...(mode === 'unavailable-share' ? { agentDeviceId: 'share:fixture' } : {}),
    };
    syncNewMakerDraftCache({ ownerStamp: owner, selectedRoute: route, selectedModelGroup: mode === 'unselected' ? undefined : { type: 'route', id: 'openai' },
      lastByVendor: {}, effortByModel: {}, fastModeByModel: {} }, owner, 'user:1', false);
    const events: string[] = [];
    const openSession = vi.fn(async () => ({ row: { id: 'created' } }));
    const h = botTaskDispatchHarness({}, {}, {
      captureSessionOwner: () => () => {}, activeOwnerScopeKey: () => 'user:1',
      getSelectedNewMakerRoute, getGroupAssistantPluginSelection, getSelectedNewMakerModelGroup,
      SessionModelUnavailableError, log: { warn: vi.fn() },
      inspectAppDefaultModel: async () => ({ available: [{ route: { ...route, providerId: 'outside', model: 'unrelated' } }] }),
      modelGroupSessionStart: {
        prepare: async (id: string) => {
          if (mode === 'resolve-error') throw new Error('catalog unavailable');
          if (mode === 'deleted' || id !== 'openai') return null;
          if (mode === 'unavailable-share') return { token: 'pick' };
          if (mode === 'disabled') return { token: 'pick', unavailable: { outcome: 'unavailable',
            trace: [{ providerId: 'infra', model: 'infra/gpt', agentKind: 'codex', why: 'off' }] } };
          return { token: 'pick', route: { agentKind: 'codex', model: 'gpt', providerId: 'shared', agentDeviceId: 'share:chris' } };
        },
        attach: (id: string, token: string) => events.push(id + '/' + token),
      }, openSession, getRemoteNewMakerDefaults: () => ({ permissionMode: 'ask' }), permissionModeOrAsk,
      markGroupCindyTask: vi.fn(), broadcastSessionCreated: () => events.push('visible'),
    });
    const opened = await h.ensureGroupAssistantSession({ title: 'Group Cindy', projectDir: null });
    if (mode === 'disabled' || mode === 'unavailable-share' || mode === 'resolve-error') {
      expect(opened).toMatchObject({ ok: false, errorCode: 'MODEL_UNAVAILABLE' });
      expect(openSession).not.toHaveBeenCalled();
      return;
    }
    expect(opened).toMatchObject({ ok: true });
    if (mode === 'unselected' || mode === 'deleted') {
      expect(openSession).toHaveBeenCalledWith(expect.objectContaining({ body: expect.objectContaining({
        model: route.model, providerId: route.providerId,
      }) }));
      expect(events).toEqual(['visible']);
      return;
    }
    expect(openSession).toHaveBeenCalledWith(expect.objectContaining({ body: expect.objectContaining({
      model: 'gpt', providerId: 'shared', agentDeviceId: 'share:chris', permissionMode: 'ask',
    }) }));
    expect(events).toEqual(['created/pick', 'visible']);
  });

  it('feeds modelGroupSessionStart.prepare from the effective app default instead of the local fallback route', async () => {
    const owner = { dataOwnerId: 'user', ownerGeneration: 1 };
    const prepare = vi.fn(async (_id: string, _opts: { keptModelName: string; context?: { effort?: string; fastMode?: boolean | 'ultrafast' } }) => ({
      token: 'pick',
      route: { agentKind: 'cc' as const, model: 'claude-sonnet-4-6', providerId: 'shared-claude', agentDeviceId: 'share:peer', effort: 'high', fastMode: false },
    }));
    const openSession = vi.fn(async () => ({ row: { id: 'created' } }));
    const h = botTaskDispatchHarness({}, {}, {
      captureSessionOwner: () => () => {}, activeOwnerScopeKey: () => 'user:1',
      getSelectedAppDefaultRoute, getSelectedNewMakerRoute, getGroupAssistantPluginSelection, getSelectedNewMakerModelGroup,
      SessionModelUnavailableError, log: { warn: vi.fn() },
      modelGroupSessionStart: { prepare, attach: vi.fn() },
      openSession, getRemoteNewMakerDefaults: () => ({ permissionMode: 'ask' }), permissionModeOrAsk,
      markGroupCindyTask: vi.fn(), broadcastSessionCreated: vi.fn(),
    });

    syncNewMakerDraftCache({
      ownerStamp: owner,
      selectedRoute: { harness: 'codex', providerId: 'local-codex', model: 'gpt-5.4', effort: 'low', fastMode: true },
      selectedAppDefaultRoute: { harness: 'claude', providerId: 'shared-claude', model: 'claude-sonnet-4-6', effort: 'high', fastMode: false, agentDeviceId: 'share:peer' },
      selectedModelGroup: { type: 'route', id: 'merged-claude' },
      lastByVendor: {}, effortByModel: {}, fastModeByModel: {},
    }, owner, 'user:1', false);

    expect(await h.ensureGroupAssistantSession({ title: 'Group Cindy', projectDir: null })).toMatchObject({ ok: true, sessionId: 'created', created: true });
    expect(prepare).toHaveBeenLastCalledWith('merged-claude', expect.objectContaining({
      keptModelName: 'claude-sonnet-4-6',
      throwOnResolveError: true,
      context: { effort: 'high', fastMode: undefined },
    }));

    syncNewMakerDraftCache({
      ownerStamp: owner,
      selectedRoute: { harness: 'claude', providerId: 'local-claude', model: 'claude-sonnet-4-6', effort: 'high', fastMode: false },
      selectedAppDefaultRoute: { harness: 'codex', providerId: 'remote-codex', model: 'gpt-5.4', effort: 'medium', fastMode: 'ultrafast', agentDeviceId: 'peer-b' },
      selectedModelGroup: { type: 'route', id: 'merged-codex' },
      lastByVendor: {}, effortByModel: {}, fastModeByModel: {},
    }, owner, 'user:1', false);

    expect(await h.ensureGroupAssistantSession({ title: 'Group Cindy', projectDir: null })).toMatchObject({ ok: true, sessionId: 'created', created: true });
    expect(prepare).toHaveBeenLastCalledWith('merged-codex', expect.objectContaining({
      keptModelName: 'gpt-5.4',
      throwOnResolveError: true,
      context: { effort: 'medium', fastMode: 'ultrafast' },
    }));
  });

  it.each([null, 'remote-device'])('admits the saved permission on the routed plugin engine at %s', async deviceId => {
    const owner = { dataOwnerId: 'user', ownerGeneration: 1 };
    const providerId = 'acp-plugin:fixture:engine';
    const engine = { key: 'fixture:engine', name: 'Fixture', availability: { state: 'available' }, models: [{ id: 'chosen' }],
      permissionModes: [{ id: 'ask' }, { id: 'plan' }], defaultPermissionMode: 'ask' };
    const openSession = vi.fn(async () => ({ row: { id: 'created' } }));
    const admit = (target: Parameters<typeof admitPluginEngineSwitchTarget>[0]) =>
      admitPluginEngineSwitchTarget(target, [engine as Parameters<typeof admitPluginEngineSwitchTarget>[1][number]]);
    const h = botTaskDispatchHarness({}, {}, {
      captureSessionOwner: () => () => {}, activeOwnerScopeKey: () => 'user:1',
      getGroupAssistantPluginSelection, getSelectedNewMakerRoute, admitLocalPluginEngineSwitchTarget: admit,
      modelGroupSessionStart: { prepare: async () => ({ token: 't', route: {
        agentKind: 'acp', providerId, model: 'chosen', agentDeviceId: deviceId,
      } }), attach: vi.fn() },
      listPluginEngineViews: () => [engine], agentSwitchDeps: { admitRemotePluginEngineTarget: (_device: string, target: Parameters<typeof admit>[0]) => admit(target) },
      openSession, markGroupCindyTask: vi.fn(), broadcastSessionCreated: vi.fn(), log: { warn: vi.fn() },
    });
    for (const [requested, expected] of [['plan', 'plan'], ['acceptEdits', 'ask']] as const) {
      syncNewMakerDraftCache({ ownerStamp: owner, selectedModelGroup: { type: 'route', id: 'plugins' },
        permissionMode: requested, lastByVendor: {}, effortByModel: {}, fastModeByModel: {} }, owner, 'user:1', false);
      expect(getSelectedNewMakerPermissionMode('other')).toBeUndefined();
      expect(await h.ensureGroupAssistantSession({ title: 'Group Cindy', projectDir: null })).toMatchObject({ ok: true });
      expect(openSession).toHaveBeenLastCalledWith(expect.objectContaining({ body: expect.objectContaining({
        agentKind: 'acp', providerId, agentDeviceId: deviceId, permissionMode: expected,
      }) }));
    }
  });

  it('queues the first public Cindy input against the task opened with the selected local plugin engine', async () => {
    const owner = { dataOwnerId: 'user', ownerGeneration: 1 };
    const providerId = 'acp-plugin:fixture:engine';
    const selection = { providerId, modelId: 'chosen', permissionMode: 'plan' };
    const push = (selectedPluginEngine: unknown) => syncNewMakerDraftCache({ ownerStamp: owner,
      selectedPluginEngine, lastByVendor: {}, effortByModel: {}, fastModeByModel: {} }, owner, 'user:1', false);
    const openSession = vi.fn(async () => ({ row: { id: 'created' } }));
    const engine = { key: 'fixture:engine', providerId, name: 'Fixture Engine',
      availability: { state: 'available' }, models: [{ id: 'chosen' }],
      permissionModes: [{ id: 'plan' }, { id: 'ask' }], defaultPermissionMode: 'ask' };
    const localModel = { harness: 'codex', model: 'gpt-local', providerId: 'openai', effort: 'medium', fastMode: false };
    const inspectAppDefaultModel = vi.fn(async () => ({ available: [{ route: localModel }] }));
    const teammatePluginEngineModelChoices = vi.fn(() => (engine.availability.state === 'available'
      ? [{ route: { providerId, model: 'chosen' }, displayName: 'Fixture Model' }] : []));
    const h = botTaskDispatchHarness({ created: { permissionMode: 'plan', planModeEnabled: true } }, {}, {
      captureSessionOwner: () => () => {}, activeOwnerScopeKey: () => 'user:1',
      getGroupAssistantPluginSelection, getSelectedAppDefaultRoute, getSelectedNewMakerRoute, admitPluginEngineSwitchTarget,
      admitLocalPluginEngineSwitchTarget: (target: Parameters<typeof admitPluginEngineSwitchTarget>[0]) =>
        admitPluginEngineSwitchTarget(target, [engine as Parameters<typeof admitPluginEngineSwitchTarget>[1][number]]),
      SessionModelUnavailableError, PLUGIN_ENGINE_DEFAULT_MODEL, isIpcError,
      listPluginEngineViews: () => [engine], openSession, markGroupCindyTask: vi.fn(), broadcastSessionCreated: vi.fn(), agentSwitchDeps: {},
      inspectAppDefaultModel, teammatePluginEngineModelChoices, getRemoteNewMakerDefaults: () => ({ permissionMode: 'ask' }),
      permissionModeOrAsk: (mode: string | undefined) => mode ?? 'ask', log: { warn: vi.fn() },
      maker: { getSession: () => undefined, getSessionMeta: async () => ({ agentKind: 'acp' }) },
    });
    const request = { title: 'Group Cindy', projectDir: null };
    expect(push(selection)).toBe(true);
    expect(getGroupAssistantPluginSelection('other')).toBeUndefined();
    const opened = await h.ensureGroupAssistantSession(request);
    expect(opened).toMatchObject({ ok: true, sessionId: 'created', created: true });
    expect(openSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ body: expect.objectContaining({
      agentKind: 'acp', providerId, model: 'chosen', permissionMode: 'plan',
    }) }));
    const input = { targetSessionId: opened.sessionId, clientId: 'bot-group:turn', message: 'Hello' };
    expect(await h.groupDispatch({ ...input, groupAssistantTask: true })).toMatchObject({ ok: true, wakeKind: 'queued' });
    expect(h.scope.enqueueSendToSessionMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(input));
    push({ ...selection, providerId: 'bad' });
    expect(await h.ensureGroupAssistantSession(request)).toMatchObject({ ok: false, errorCode: 'LANE_UNAVAILABLE' });
    expect(openSession).toHaveBeenCalledTimes(1);
    engine.availability.state = 'unavailable';
    push(selection);
    expect(await h.ensureGroupAssistantSession(request))
      .toMatchObject({ ok: true, modelFallback: { name: 'gpt-local' } });
    expect(openSession).toHaveBeenCalledTimes(2);
    push({ ...selection, deviceId: 'another-device' });
    expect(await h.ensureGroupAssistantSession(request))
      .toMatchObject({ ok: true, sessionId: 'created', created: true, modelFallback: { name: 'gpt-local' } });
    expect(openSession).toHaveBeenLastCalledWith(expect.objectContaining({ body: expect.objectContaining({
      agentKind: 'codex', providerId: 'openai', model: 'gpt-local',
    }) }));
    inspectAppDefaultModel.mockResolvedValueOnce({ available: [] });
    expect(await h.ensureGroupAssistantSession(request))
      .toMatchObject({ ok: false, errorCode: 'MODEL_UNAVAILABLE' });
    expect(openSession).toHaveBeenCalledTimes(3);
    engine.availability.state = 'available';
    inspectAppDefaultModel.mockResolvedValueOnce({ available: [] });
    expect(await h.ensureGroupAssistantSession(request))
      .toMatchObject({ ok: true, sessionId: 'created', created: true, modelFallback: { name: 'Fixture Model' } });
    expect(openSession).toHaveBeenLastCalledWith(expect.objectContaining({ body: expect.objectContaining({
      agentKind: 'acp', providerId, model: 'chosen', permissionMode: 'ask',
    }) }));
    push(undefined);
  });

  it('treats an unconfirmed local plugin catalog as model unavailable for group fallback', async () => {
    const owner = { dataOwnerId: 'user', ownerGeneration: 1 };
    const providerId = 'acp-plugin:fixture:engine';
    const selection = { providerId, modelId: 'chosen', permissionMode: 'plan' };
    const engine = {
      key: 'fixture:engine', providerId, name: 'Fixture Engine', availability: { state: 'available' },
      models: [{ id: 'chosen' }], permissionModes: [{ id: 'plan' }, { id: 'ask' }], defaultPermissionMode: 'ask',
    };
    const localModel = { harness: 'codex', model: 'gpt-local', providerId: 'openai', effort: 'medium', fastMode: false };
    const openSession = vi.fn(async () => ({ row: { id: 'created' } }));
    const h = botTaskDispatchHarness({}, {}, {
      captureSessionOwner: () => () => {}, activeOwnerScopeKey: () => 'user:1',
      getGroupAssistantPluginSelection, getSelectedAppDefaultRoute, getSelectedNewMakerRoute,
      admitPluginEngineSwitchTarget,
      admitLocalPluginEngineSwitchTarget: async () => {
        throw createIpcError('MODEL_CATALOG_UNCONFIRMED', 'The model list could not be confirmed. The saved model selection has been kept.');
      },
      SessionModelUnavailableError, PLUGIN_ENGINE_DEFAULT_MODEL, isIpcError,
      listPluginEngineViews: () => [engine], teammatePluginEngineModelChoices: () => [],
      inspectAppDefaultModel: vi.fn(async () => ({ available: [{ route: localModel }] })),
      openSession, markGroupCindyTask: vi.fn(), broadcastSessionCreated: vi.fn(), agentSwitchDeps: {},
      getRemoteNewMakerDefaults: () => ({ permissionMode: 'ask' }),
      permissionModeOrAsk: (mode: string | undefined) => mode ?? 'ask', log: { warn: vi.fn() },
      maker: { getSession: () => undefined, getSessionMeta: async () => ({ agentKind: 'acp' }) },
    });
    const push = (selectedPluginEngine: unknown) => syncNewMakerDraftCache({ ownerStamp: owner,
      selectedPluginEngine, lastByVendor: {}, effortByModel: {}, fastModeByModel: {} }, owner, 'user:1', false);
    expect(push(selection)).toBe(true);
    try {
      expect(await h.ensureGroupAssistantSession({ title: 'Group Cindy', projectDir: null }))
        .toMatchObject({ ok: true, sessionId: 'created', created: true, modelFallback: { name: 'gpt-local' } });
      expect(openSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ body: expect.objectContaining({
        agentKind: 'codex', providerId: 'openai', model: 'gpt-local',
      }) }));
    } finally {
      push(undefined);
    }
  });

  it.each(['provider missing', 'model missing', 'engine missing', 'no fallback', 'bad tuning'] as const)(
    'uses only an admitted local model for a built-in Cindy selection (%s)', async scenario => {
      const owner = { dataOwnerId: 'user', ownerGeneration: 1 };
      const local = { harness: 'codex', model: 'local', providerId: 'local-provider', effort: '', fastMode: false };
      const selected = { ...local,
        ...(scenario === 'provider missing' || scenario === 'no fallback' ? { providerId: 'gone' } : {}),
        ...(scenario === 'model missing' ? { model: 'gone' } : {}),
        ...(scenario === 'engine missing' ? { harness: 'claude' } : {}),
        ...(scenario === 'bad tuning' ? { fastMode: true } : {}),
      };
      const persist = vi.fn((_selection: ReturnType<typeof resolveSessionExecutionSelection>) => ({ row: { id: 'created' } }));
      const openSession = async ({ body }: { body: SessionModelSelection }) => persist(resolveSessionExecutionSelection({
        selection: body, availableAgents: ['codex'], availableModels: [{ id: local.model }], hasCindyAiApiKey: true,
        providerRouting: { availability: { 'claude-code': [], pi: [], codex: [{ id: local.providerId, name: 'Local', models: [local.model] }] },
          resolveDefaultProviderIdForModel: () => local.providerId },
      }));
      const h = botTaskDispatchHarness({}, {}, {
        captureSessionOwner: () => () => {}, activeOwnerScopeKey: () => 'user:1',
        getGroupAssistantPluginSelection, getSelectedAppDefaultRoute, getSelectedNewMakerRoute, SessionModelUnavailableError,
        inspectAppDefaultModel: async () => ({ available: scenario === 'no fallback' ? [] : [{ route: local }] }),
        listPluginEngineViews: () => [], teammatePluginEngineModelChoices: () => [],
        getRemoteNewMakerDefaults: () => ({ permissionMode: 'ask' }), permissionModeOrAsk,
        openSession, markGroupCindyTask: vi.fn(), broadcastSessionCreated: vi.fn(), log: { warn: vi.fn() },
      });
      const push = (selectedRoute?: typeof selected) => syncNewMakerDraftCache({ ownerStamp: owner,
        selectedRoute, lastByVendor: {}, effortByModel: {}, fastModeByModel: {} }, owner, 'user:1', false);
      expect(push(selected)).toBe(true);
      try {
        const opened = await h.ensureGroupAssistantSession({ title: 'Group Cindy', projectDir: null });
        if (scenario === 'no fallback' || scenario === 'bad tuning') {
          expect(opened).toMatchObject({ ok: false, errorCode: scenario === 'no fallback' ? 'MODEL_UNAVAILABLE' : 'LANE_UNAVAILABLE' });
          expect(persist).not.toHaveBeenCalled();
        } else {
          expect(opened).toMatchObject({ ok: true, modelFallback: { name: local.model } });
          expect(persist).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ model: local.model, providerId: local.providerId }));
        }
      } finally {
        push();
      }
    },
  );

  describe('group Cindy default effort compatibility (#18686)', () => {
    it('omits stale unsupported default effort for a Pi custom model with efforts: [] without switching model or provider', async () => {
      const owner = { dataOwnerId: 'user-pi-no-effort', ownerGeneration: 1 };
      const selected = { harness: 'pi' as const, model: 'custom-pi-gateway/model-a', providerId: 'custom-pi', effort: 'low', fastMode: false };
      const persist = vi.fn((_selection: ReturnType<typeof resolveSessionExecutionSelection>) => ({ row: { id: 'created-pi' } }));
      const openSession = vi.fn(async ({ body }: { body: SessionModelSelection }) => persist(resolveSessionExecutionSelection({
        selection: body,
        availableAgents: ['pi'],
        availableModels: [{ id: selected.model, efforts: [], defaultEffort: null }],
        hasCindyAiApiKey: false,
        providerRouting: {
          availability: { 'claude-code': [], codex: [], pi: [{ id: selected.providerId, name: 'Custom Pi', models: [selected.model] }] },
          resolveDefaultProviderIdForModel: () => selected.providerId,
        },
      })));
      const inspectAppDefaultModel = vi.fn(async () => ({ available: [] }));
      const h = botTaskDispatchHarness({}, {}, {
        captureSessionOwner: () => () => {}, activeOwnerScopeKey: () => 'user-pi-no-effort:1',
        getGroupAssistantPluginSelection, getSelectedAppDefaultRoute, getSelectedNewMakerRoute, SessionModelUnavailableError,
        inspectAppDefaultModel, listPluginEngineViews: () => [], teammatePluginEngineModelChoices: () => [],
        getRemoteNewMakerDefaults: () => ({ permissionMode: 'ask' }), permissionModeOrAsk,
        openSession, markGroupCindyTask: vi.fn(), broadcastSessionCreated: vi.fn(), log: { warn: vi.fn() },
      });
      expect(syncNewMakerDraftCache({ ownerStamp: owner, selectedRoute: selected, lastByVendor: {}, effortByModel: {}, fastModeByModel: {} }, owner, 'user-pi-no-effort:1', false)).toBe(true);
      try {
        const opened = await h.ensureGroupAssistantSession({ title: 'Group Cindy', projectDir: null });
        expect(opened).toEqual({ ok: true, sessionId: 'created-pi', created: true });
        expect(inspectAppDefaultModel).not.toHaveBeenCalled();
        expect(persist).toHaveBeenCalledExactlyOnceWith({
          agentKind: 'pi',
          model: selected.model,
          providerId: selected.providerId,
          effort: undefined,
          fastMode: false,
        });
      } finally {
        syncNewMakerDraftCache({ ownerStamp: owner, lastByVendor: {}, effortByModel: {}, fastModeByModel: {} }, owner, 'user-pi-no-effort:1', false);
      }
    });

    it.each([
      { efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', routeEffort: 'low', expectedEffort: 'low', expectedCalls: 1 },
      { efforts: ['medium', 'high'], defaultEffort: null, routeEffort: 'low', expectedEffort: undefined, expectedCalls: 2 },
      { efforts: ['medium', 'high'], defaultEffort: 'medium', routeEffort: 'low', expectedEffort: 'medium', expectedCalls: 2 },
    ])('preserves valid default effort and omits unsupported stale effort ($routeEffort on $efforts, default $defaultEffort)', async ({
      efforts, defaultEffort, routeEffort, expectedEffort, expectedCalls,
    }) => {
      const owner = { dataOwnerId: 'user-effort-matrix', ownerGeneration: 1 };
      const selected = { harness: 'pi' as const, model: 'pi-model', providerId: 'custom-pi', effort: routeEffort, fastMode: false };
      const persist = vi.fn((_selection: ReturnType<typeof resolveSessionExecutionSelection>) => ({ row: { id: 'created-matrix' } }));
      const openSession = vi.fn(async ({ body }: { body: SessionModelSelection }) => persist(resolveSessionExecutionSelection({
        selection: body,
        availableAgents: ['pi'],
        availableModels: [{ id: selected.model, efforts, defaultEffort }],
        hasCindyAiApiKey: false,
        providerRouting: {
          availability: { 'claude-code': [], codex: [], pi: [{ id: selected.providerId, name: 'Custom Pi', models: [selected.model] }] },
          resolveDefaultProviderIdForModel: () => selected.providerId,
        },
      })));
      const inspectAppDefaultModel = vi.fn(async () => ({ available: [] }));
      const h = botTaskDispatchHarness({}, {}, {
        captureSessionOwner: () => () => {}, activeOwnerScopeKey: () => 'user-effort-matrix:1',
        getGroupAssistantPluginSelection, getSelectedAppDefaultRoute, getSelectedNewMakerRoute, SessionModelUnavailableError,
        inspectAppDefaultModel, listPluginEngineViews: () => [], teammatePluginEngineModelChoices: () => [],
        getRemoteNewMakerDefaults: () => ({ permissionMode: 'ask' }), permissionModeOrAsk,
        openSession, markGroupCindyTask: vi.fn(), broadcastSessionCreated: vi.fn(), log: { warn: vi.fn() },
      });
      expect(syncNewMakerDraftCache({ ownerStamp: owner, selectedRoute: selected, lastByVendor: {}, effortByModel: {}, fastModeByModel: {} }, owner, 'user-effort-matrix:1', false)).toBe(true);
      try {
        const opened = await h.ensureGroupAssistantSession({ title: 'Group Cindy', projectDir: null });
        expect(opened).toEqual({ ok: true, sessionId: 'created-matrix', created: true });
        expect(openSession).toHaveBeenCalledTimes(expectedCalls);
        expect(inspectAppDefaultModel).not.toHaveBeenCalled();
        expect(persist).toHaveBeenCalledExactlyOnceWith({
          agentKind: 'pi',
          model: selected.model,
          providerId: selected.providerId,
          effort: expectedEffort,
          fastMode: false,
        });
      } finally {
        syncNewMakerDraftCache({ ownerStamp: owner, lastByVendor: {}, effortByModel: {}, fastModeByModel: {} }, owner, 'user-effort-matrix:1', false);
      }
    });

    it('omits stale unsupported effort on openAvailableModel fallback pick without failing', async () => {
      const owner = { dataOwnerId: 'user-fallback-effort', ownerGeneration: 1 };
      const missing = { harness: 'pi' as const, model: 'gone-model', providerId: 'gone-provider', effort: 'low', fastMode: false };
      const fallbackPick = { harness: 'pi' as const, model: 'local-pi-no-effort', providerId: 'local-pi', effort: 'low', fastMode: false };
      const persist = vi.fn((_selection: ReturnType<typeof resolveSessionExecutionSelection>) => ({ row: { id: 'created-fallback' } }));
      const openSession = vi.fn(async ({ body }: { body: SessionModelSelection }) => persist(resolveSessionExecutionSelection({
        selection: body,
        availableAgents: ['pi'],
        availableModels: [{ id: fallbackPick.model, efforts: [], defaultEffort: null }],
        hasCindyAiApiKey: false,
        providerRouting: {
          availability: { 'claude-code': [], codex: [], pi: [{ id: fallbackPick.providerId, name: 'Local Pi', models: [fallbackPick.model] }] },
          resolveDefaultProviderIdForModel: () => fallbackPick.providerId,
        },
      })));
      const h = botTaskDispatchHarness({}, {}, {
        captureSessionOwner: () => () => {}, activeOwnerScopeKey: () => 'user-fallback-effort:1',
        getGroupAssistantPluginSelection, getSelectedAppDefaultRoute, getSelectedNewMakerRoute, SessionModelUnavailableError,
        inspectAppDefaultModel: async () => ({ available: [{ route: fallbackPick }] }),
        listPluginEngineViews: () => [], teammatePluginEngineModelChoices: () => [],
        getRemoteNewMakerDefaults: () => ({ permissionMode: 'ask' }), permissionModeOrAsk,
        openSession, markGroupCindyTask: vi.fn(), broadcastSessionCreated: vi.fn(), log: { warn: vi.fn() },
      });
      expect(syncNewMakerDraftCache({ ownerStamp: owner, selectedRoute: missing, lastByVendor: {}, effortByModel: {}, fastModeByModel: {} }, owner, 'user-fallback-effort:1', false)).toBe(true);
      try {
        const opened = await h.ensureGroupAssistantSession({ title: 'Group Cindy', projectDir: null });
        expect(opened).toEqual({ ok: true, sessionId: 'created-fallback', created: true, modelFallback: { name: fallbackPick.model } });
        expect(persist).toHaveBeenCalledExactlyOnceWith({
          agentKind: 'pi',
          model: fallbackPick.model,
          providerId: fallbackPick.providerId,
          effort: undefined,
          fastMode: false,
        });
      } finally {
        syncNewMakerDraftCache({ ownerStamp: owner, lastByVendor: {}, effortByModel: {}, fastModeByModel: {} }, owner, 'user-fallback-effort:1', false);
      }
    });

    it('keeps #13163 boundary when unsupported fastMode remains after omitting stale effort', async () => {
      const owner = { dataOwnerId: 'user-fast-reject', ownerGeneration: 1 };
      const selected = { harness: 'pi' as const, model: 'custom-pi-no-fast', providerId: 'custom-pi', effort: 'low', fastMode: true };
      const persist = vi.fn((_selection: ReturnType<typeof resolveSessionExecutionSelection>) => ({ row: { id: 'should-not-open' } }));
      const openSession = vi.fn(async ({ body }: { body: SessionModelSelection }) => persist(resolveSessionExecutionSelection({
        selection: body,
        availableAgents: ['pi'],
        availableModels: [{ id: selected.model, efforts: [], supportsFastMode: false }],
        hasCindyAiApiKey: false,
        providerRouting: {
          availability: { 'claude-code': [], codex: [], pi: [{ id: selected.providerId, name: 'Custom Pi', models: [selected.model] }] },
          resolveDefaultProviderIdForModel: () => selected.providerId,
        },
      })));
      const inspectAppDefaultModel = vi.fn(async () => ({ available: [{ route: { ...selected, effort: '', fastMode: false } }] }));
      const h = botTaskDispatchHarness({}, {}, {
        captureSessionOwner: () => () => {}, activeOwnerScopeKey: () => 'user-fast-reject:1',
        getGroupAssistantPluginSelection, getSelectedAppDefaultRoute, getSelectedNewMakerRoute, SessionModelUnavailableError,
        inspectAppDefaultModel, listPluginEngineViews: () => [], teammatePluginEngineModelChoices: () => [],
        getRemoteNewMakerDefaults: () => ({ permissionMode: 'ask' }), permissionModeOrAsk,
        openSession, markGroupCindyTask: vi.fn(), broadcastSessionCreated: vi.fn(), log: { warn: vi.fn() },
      });
      expect(syncNewMakerDraftCache({ ownerStamp: owner, selectedRoute: selected, lastByVendor: {}, effortByModel: {}, fastModeByModel: {} }, owner, 'user-fast-reject:1', false)).toBe(true);
      try {
        const opened = await h.ensureGroupAssistantSession({ title: 'Group Cindy', projectDir: null });
        expect(opened).toMatchObject({ ok: false, errorCode: 'LANE_UNAVAILABLE' });
        expect(inspectAppDefaultModel).not.toHaveBeenCalled();
        expect(persist).not.toHaveBeenCalled();
      } finally {
        syncNewMakerDraftCache({ ownerStamp: owner, lastByVendor: {}, effortByModel: {}, fastModeByModel: {} }, owner, 'user-fast-reject:1', false);
      }
    });

    it('omits stale unsupported effort on a local model-group built-in route without failing', async () => {
      const owner = { dataOwnerId: 'user-group-effort', ownerGeneration: 1 };
      const picked = { agentKind: 'pi' as const, model: 'group-pi-no-effort', providerId: 'custom-pi', effort: 'low', fastMode: false };
      const persist = vi.fn((_selection: ReturnType<typeof resolveSessionExecutionSelection>) => ({ row: { id: 'created-group-pi' } }));
      const openSession = vi.fn(async ({ body }: { body: SessionModelSelection }) => persist(resolveSessionExecutionSelection({
        selection: body,
        availableAgents: ['pi'],
        availableModels: [{ id: picked.model, efforts: [], defaultEffort: null }],
        hasCindyAiApiKey: false,
        providerRouting: {
          availability: { 'claude-code': [], codex: [], pi: [{ id: picked.providerId, name: 'Custom Pi', models: [picked.model] }] },
          resolveDefaultProviderIdForModel: () => picked.providerId,
        },
      })));
      const attach = vi.fn();
      const h = botTaskDispatchHarness({}, {}, {
        captureSessionOwner: () => () => {}, activeOwnerScopeKey: () => 'user-group-effort:1',
        getGroupAssistantPluginSelection, getSelectedAppDefaultRoute, getSelectedNewMakerRoute, getSelectedNewMakerModelGroup,
        refreshAutoModelGroupRoutes: vi.fn(async () => undefined),
        modelGroupSessionStart: {
          prepare: vi.fn(async () => ({ token: 'group-tok', route: picked })),
          attach,
        },
        SessionModelUnavailableError,
        getRemoteNewMakerDefaults: () => ({ permissionMode: 'ask' }), permissionModeOrAsk,
        openSession, markGroupCindyTask: vi.fn(), broadcastSessionCreated: vi.fn(), log: { warn: vi.fn() },
      });
      expect(syncNewMakerDraftCache({
        ownerStamp: owner,
        selectedRoute: { harness: 'pi', model: picked.model, providerId: picked.providerId, effort: 'low', fastMode: false },
        selectedModelGroup: { type: 'route', id: 'custom-group' },
        lastByVendor: {}, effortByModel: {}, fastModeByModel: {},
      }, owner, 'user-group-effort:1', false)).toBe(true);
      try {
        const opened = await h.ensureGroupAssistantSession({ title: 'Group Cindy', projectDir: null });
        expect(opened).toEqual({ ok: true, sessionId: 'created-group-pi', created: true });
        expect(attach).toHaveBeenCalledExactlyOnceWith('created-group-pi', 'group-tok');
        expect(persist).toHaveBeenCalledExactlyOnceWith({
          agentKind: 'pi',
          model: picked.model,
          providerId: picked.providerId,
          effort: undefined,
          fastMode: false,
        });
      } finally {
        syncNewMakerDraftCache({ ownerStamp: owner, lastByVendor: {}, effortByModel: {}, fastModeByModel: {} }, owner, 'user-group-effort:1', false);
      }
    });

    it('passes ignoreLocalDraftDefaults on retry so providerId: null does not re-inherit stale default effort from readDefault', async () => {
      const owner = { dataOwnerId: 'user-null-provider', ownerGeneration: 1 };
      const selected = { harness: 'pi' as const, model: 'custom-pi-default-provider', providerId: null, effort: 'low', fastMode: false };
      const resolve = createSessionExecutionResolver({
        captureOwner: () => () => {},
        readCaller: vi.fn(),
        readDefault: () => ({ agentKind: 'pi', model: selected.model, providerId: null, effort: 'low', fastMode: false }),
        availableAgents: () => ['pi'],
        availableModels: () => [{ id: selected.model, efforts: [], defaultEffort: null }],
        readProviderRouting: async () => ({
          availability: { 'claude-code': [], codex: [], pi: [{ id: 'default-pi', name: 'Default Pi', models: [selected.model] }] },
          resolveDefaultProviderIdForModel: () => 'default-pi',
        }),
        hasCindyAiApiKey: () => false,
      });
      const persist = vi.fn((_selection: ReturnType<typeof resolveSessionExecutionSelection>) => ({ row: { id: 'created-null-provider' } }));
      const openSession = vi.fn(async ({ body, ignoreLocalDraftDefaults }: { body: SessionModelSelection; ignoreLocalDraftDefaults?: boolean }) =>
        persist(await resolve(body, ignoreLocalDraftDefaults ? null : undefined)));
      const h = botTaskDispatchHarness({}, {}, {
        captureSessionOwner: () => () => {}, activeOwnerScopeKey: () => 'user-null-provider:1',
        getGroupAssistantPluginSelection, getSelectedAppDefaultRoute, getSelectedNewMakerRoute, SessionModelUnavailableError,
        inspectAppDefaultModel: vi.fn(async () => ({ available: [] })),
        listPluginEngineViews: () => [], teammatePluginEngineModelChoices: () => [],
        getRemoteNewMakerDefaults: () => ({ permissionMode: 'ask' }), permissionModeOrAsk,
        openSession, markGroupCindyTask: vi.fn(), broadcastSessionCreated: vi.fn(), log: { warn: vi.fn() },
      });
      expect(syncNewMakerDraftCache({ ownerStamp: owner, selectedRoute: selected, lastByVendor: {}, effortByModel: {}, fastModeByModel: {} }, owner, 'user-null-provider:1', false)).toBe(true);
      try {
        const opened = await h.ensureGroupAssistantSession({ title: 'Group Cindy', projectDir: null });
        expect(opened).toEqual({ ok: true, sessionId: 'created-null-provider', created: true });
        expect(openSession).toHaveBeenCalledTimes(2);
        expect(openSession.mock.calls[1]?.[0]).toMatchObject({ ignoreLocalDraftDefaults: true, body: { effort: undefined } });
        expect(persist).toHaveBeenCalledExactlyOnceWith({
          agentKind: 'pi',
          model: selected.model,
          providerId: 'default-pi',
          effort: undefined,
          fastMode: false,
        });
      } finally {
        syncNewMakerDraftCache({ ownerStamp: owner, lastByVendor: {}, effortByModel: {}, fastModeByModel: {} }, owner, 'user-null-provider:1', false);
      }
    });
  });

  describe('direct remote app defaults for Cindy group tasks', () => {
    const providerId = 'acp-plugin:fixture:engine';
    const plugin = { providerId, modelId: 'gemini-4-neon', effort: 'high', permissionMode: 'plan' };
    const local: CompanionModelRoute = { harness: 'codex', providerId: 'openai', model: 'gpt-local', effort: 'medium', fastMode: false };
    const shared: CompanionModelRoute = { harness: 'claude', providerId: 'shared-claude', model: 'claude-remote',
      effort: 'high', fastMode: 'ultrafast', agentDeviceId: 'share:peer' };
    const request = { title: 'Group Cindy', projectDir: '/projects/cindy' };

    function openGroupTask(selection: { selectedAppDefaultRoute?: CompanionModelRoute; selectedPluginEngine?: unknown }) {
      const owner = { dataOwnerId: 'group-default', ownerGeneration: 1 };
      expect(syncNewMakerDraftCache({ ownerStamp: owner, selectedRoute: local, ...selection,
        lastByVendor: {}, effortByModel: {}, fastModeByModel: {} }, owner, 'group-default:1', false)).toBe(true);
      const openSession = vi.fn<(input: { body: SessionOpenBody }) => Promise<{ row: { id: string } }>>(
        async () => ({ row: { id: 'created' } }),
      );
      const listEngines = vi.fn<Parameters<typeof admitRemotePluginEngineSwitchTarget>[0]['listEngines']>().mockResolvedValue({
        ok: true, result: [{ key: 'fixture:engine', providerId, name: 'Fixture', availability: { state: 'available' },
          remoteUse: { supported: true, enabled: true }, defaultModelAllowed: false,
          models: [{ id: plugin.modelId, displayName: 'Gemini', efforts: ['high'] }],
          permissionModes: [{ id: 'ask', displayName: 'Ask' }, { id: 'plan', displayName: 'Plan' }], defaultPermissionMode: 'ask' }],
      });
      const admitRemotePluginEngineTarget = vi.fn((deviceId: string, target: Parameters<typeof admitRemotePluginEngineSwitchTarget>[2]) =>
        admitRemotePluginEngineSwitchTarget({ listEngines, unreachableCode: 'REMOTE_AGENT_DEVICE_UNREACHABLE' }, deviceId, target));
      const readUsableAgentDeviceCatalog = vi.fn(async () => ({ views: [], stale: false }));
      const inspectAppDefaultModel = vi.fn(async () => ({ available: [{ route: shared }, { route: local }] }));
      const warn = vi.fn();
      const readTask = vi.fn<() => Promise<Array<Record<string, unknown>>>>().mockResolvedValue([]);
      const dbChain = { from: () => dbChain, where: () => dbChain, limit: readTask };
      const h = botTaskDispatchHarness({}, {}, {
        captureSessionOwner: () => () => {}, activeOwnerScopeKey: () => 'group-default:1',
        getGroupAssistantPluginSelection, getSelectedNewMakerRoute, SessionModelUnavailableError,
        admitPluginEngineSwitchTarget, agentSwitchDeps: { admitRemotePluginEngineTarget }, readUsableAgentDeviceCatalog,
        getRemoteNewMakerDefaults: () => ({ permissionMode: 'acceptEdits' }), permissionModeOrAsk,
        openSession, markGroupCindyTask: vi.fn(), broadcastSessionCreated: vi.fn(), inspectAppDefaultModel, log: { warn }, isIpcError,
        getDbClient: () => ({ drizzle: { select: () => dbChain } }),
      });
      return { ...h, openSession, listEngines, admitRemotePluginEngineTarget, readUsableAgentDeviceCatalog, inspectAppDefaultModel, warn, readTask };
    }

    it.each(['studio-mac', 'share:gemini'])('opens an admitted ACP default at %s with a local workspace', async deviceId => {
      const h = openGroupTask({ selectedPluginEngine: { ...plugin, deviceId } });
      expect(await h.ensureGroupAssistantSession(request)).toEqual({ ok: true, sessionId: 'created', created: true });
      expect(h.admitRemotePluginEngineTarget).toHaveBeenCalledExactlyOnceWith(deviceId, expect.objectContaining({
        providerId, model: plugin.modelId, effort: 'high', permissionMode: 'plan',
      }));
      expect(h.openSession.mock.calls[0]?.[0].body).toMatchObject({ ...request, workspaceKind: 'project', workingDir: request.projectDir,
        agentKind: 'acp', providerId, model: plugin.modelId, agentDeviceId: deviceId, effort: 'high', permissionMode: 'plan' });
      expect(h.openSession.mock.calls[0]?.[0].body.remoteHostId).toBeUndefined();
      expect(h.inspectAppDefaultModel).not.toHaveBeenCalled();
    });

    it.each(['studio-mac', 'share:peer'])('opens an admitted built-in default at %s with the local permission mode', async agentDeviceId => {
      const h = openGroupTask({ selectedAppDefaultRoute: { ...shared, agentDeviceId } });
      expect(await h.ensureGroupAssistantSession({ ...request, projectDir: null })).toEqual({ ok: true, sessionId: 'created', created: true });
      expect(h.readUsableAgentDeviceCatalog).toHaveBeenCalledExactlyOnceWith(agentDeviceId, 'claude-code', shared.model, shared.providerId,
        undefined, { waitForRefresh: true });
      expect(h.openSession.mock.calls[0]?.[0].body).toMatchObject({ workspaceKind: 'dialogue', projectDir: null, agentKind: 'cc',
        providerId: shared.providerId, model: shared.model, agentDeviceId, effort: 'high', fastMode: 'ultrafast', permissionMode: 'acceptEdits' });
      expect(h.openSession.mock.calls[0]?.[0].body.remoteHostId).toBeUndefined();
      expect(h.inspectAppDefaultModel).not.toHaveBeenCalled();
    });

    it.each([{ ok: false }, { ok: true, result: [] }])('uses a local fallback when remote ACP admission returns %j', async reply => {
      const h = openGroupTask({ selectedPluginEngine: { ...plugin, deviceId: 'share:gemini' } });
      h.listEngines.mockResolvedValueOnce(reply);
      expect(await h.ensureGroupAssistantSession(request)).toEqual({ ok: true, sessionId: 'created', created: true, modelFallback: { name: local.model } });
      expect(h.listEngines).toHaveBeenCalledExactlyOnceWith('share:gemini');
      expect(h.openSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ body: expect.objectContaining({ model: local.model, providerId: local.providerId }) }));
      expect(h.openSession.mock.calls[0]?.[0].body.agentDeviceId).toBeUndefined();
      expect(h.warn).toHaveBeenCalledWith(expect.stringContaining('answering with an available model'), { from: plugin.modelId, to: local.model });
    });

    it('falls back when built-in admission rejects a paused share', async () => {
      const h = openGroupTask({ selectedAppDefaultRoute: shared });
      h.readUsableAgentDeviceCatalog.mockRejectedValueOnce(createIpcError('REMOTE_AGENT_SHARE_PAUSED', 'share paused'));
      expect(await h.ensureGroupAssistantSession(request)).toMatchObject({ ok: true, modelFallback: { name: local.model } });
      expect(h.readUsableAgentDeviceCatalog).toHaveBeenCalledOnce();
      expect(h.openSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ body: expect.objectContaining({ model: local.model }) }));
    });

    it('falls back when the remote built-in model is only in a stale catalog', async () => {
      const h = openGroupTask({ selectedAppDefaultRoute: shared });
      h.readUsableAgentDeviceCatalog.mockResolvedValueOnce({ views: [], stale: true });
      expect(await h.ensureGroupAssistantSession(request)).toMatchObject({ ok: true, modelFallback: { name: local.model } });
      expect(h.openSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ body: expect.objectContaining({ model: local.model }) }));
    });

    it('surfaces invalid remote route configuration without fallback', async () => {
      const h = openGroupTask({ selectedAppDefaultRoute: shared });
      const error = createIpcError('INVALID_PARAMS', 'invalid remote route');
      h.readUsableAgentDeviceCatalog.mockRejectedValueOnce(error);
      expect(await h.ensureGroupAssistantSession(request)).toEqual({ ok: false, errorCode: 'LANE_UNAVAILABLE', message: error.message });
      expect(h.openSession).not.toHaveBeenCalled();
      expect(h.inspectAppDefaultModel).not.toHaveBeenCalled();
    });

    it('falls back when the selected model becomes unavailable while opening the task', async () => {
      const h = openGroupTask({ selectedAppDefaultRoute: shared });
      h.openSession.mockRejectedValueOnce(new SessionModelUnavailableError('model is no longer available'));
      expect(await h.ensureGroupAssistantSession(request)).toMatchObject({ ok: true, modelFallback: { name: local.model } });
      expect(h.openSession.mock.calls.map(([{ body }]) => [body.model, body.agentDeviceId])).toEqual([
        [shared.model, shared.agentDeviceId], [local.model, undefined],
      ]);
    });

    it.each([new Error('database write failed'), createIpcError('PRECONDITION_FAILED', 'workspace is unavailable')])(
      'surfaces an unrelated open error without fallback (%s)', async error => {
        const h = openGroupTask({ selectedAppDefaultRoute: shared });
        h.openSession.mockRejectedValueOnce(error);
        expect(await h.ensureGroupAssistantSession(request)).toEqual({ ok: false, errorCode: 'LANE_UNAVAILABLE', message: error.message });
        expect(h.openSession).toHaveBeenCalledOnce();
        expect(h.inspectAppDefaultModel).not.toHaveBeenCalled();
      },
    );

    it('rejects a malformed plugin device before admission', async () => {
      const h = openGroupTask({ selectedPluginEngine: { ...plugin, deviceId: 'invalid device' } });
      expect(await h.ensureGroupAssistantSession(request)).toMatchObject({ ok: false, errorCode: 'LANE_UNAVAILABLE' });
      expect(h.admitRemotePluginEngineTarget).not.toHaveBeenCalled();
      expect(h.openSession).not.toHaveBeenCalled();
      expect(h.inspectAppDefaultModel).not.toHaveBeenCalled();
    });

    it('reuses a local active task with a remote model', async () => {
      const h = openGroupTask({ selectedAppDefaultRoute: shared });
      h.readTask.mockResolvedValueOnce([{ status: 'active', workspaceKind: 'project', projectDir: request.projectDir,
        remoteHostId: null, agentDeviceId: shared.agentDeviceId }]);
      expect(await h.ensureGroupAssistantSession({ ...request, sessionId: 'existing' })).toEqual({ ok: true, sessionId: 'existing', created: false });
      expect(h.readUsableAgentDeviceCatalog).not.toHaveBeenCalled();
      expect(h.openSession).not.toHaveBeenCalled();
    });

    it('opens a local task when the saved workspace is on an SSH host', async () => {
      const h = openGroupTask({ selectedAppDefaultRoute: shared });
      h.readTask.mockResolvedValueOnce([{ status: 'active', workspaceKind: 'project', projectDir: request.projectDir, remoteHostId: 'ssh-host' }]);
      expect(await h.ensureGroupAssistantSession({ ...request, sessionId: 'existing' })).toEqual({ ok: true, sessionId: 'created', created: true });
      expect(h.openSession.mock.calls[0]?.[0].body.remoteHostId).toBeUndefined();
    });
  });

  it('preserves host continuations inside a group lane', async () => {
    const h = groupHarness(false);
    expect(await h.dispatchBotSessionMessage({ targetSessionId: 'child', message: 'Host continuation',
      clientId: 'input-handoff-result:request', onAccepted: h.accepted })).toMatchObject({ ok: true });
    expect(h.sentTo).toEqual([{ sessionId: 'child', planMode: false }]);
    expect(h.accepted).toHaveBeenCalledOnce();
  });
});

describe('local group task reuse return hints', () => {
  it.each([
    ['an unbound task', false, null, true],
    ['a task already returned to this opener', true, { roomId: 'room', botId: 'bot', requesterId: 'user' }, true],
    ['a task already returned to another opener', true, null, false],
  ] as const)('keeps or suppresses the send_to_session hint for %s', async (_label, authorized, target, keepsHint) => {
    const enqueue = vi.fn(async (_input: Record<string, unknown>) => undefined);
    const h = botTaskDispatchHarness({ child: { permissionMode: 'ask', planModeEnabled: false } }, {}, {
      sessionQueueOriginForDispatcher,
      readSenderIdentity: async () => ({ dispatcherSessionTitle: 'Group B',
        dispatcherBot: { id: 'bot-b', name: 'Buddy' }, dispatcherRole: 'group' }),
      botGroupChatServiceHolder: {
        hasTaskReturnAuthorization: vi.fn(() => authorized),
        taskReturnTarget: vi.fn(() => target),
      },
      enqueueSendToSessionMessage: enqueue,
    });
    expect(await h.sendToSessionInternal({ targetSessionId: 'child', dispatcherSessionId: 'group-b',
      message: 'Follow up', forceQueue: true })).toMatchObject({ ok: true, wakeKind: 'queued' });
    const origin = (enqueue.mock.calls[0]?.[0] as { origin?: Record<string, unknown> } | undefined)?.origin;
    expect(origin).toMatchObject({ kind: 'session', senderSessionId: 'group-b', senderBotId: 'bot-b' });
    expect(origin?.groupTaskReturnUnavailable === true).toBe(!keepsHint);
    const note = buildWireMessageSourceNote({ origin }, {
      sendToSession: { agentKind: 'claude-code', supportsRemote: true },
    });
    if (keepsHint) {
      expect(note).toContain('name="send_to_session"');
      expect(note).toContain('target_session_id="group-b"');
    } else {
      expect(note).toContain('把结果留在当前任务里');
      expect(note).not.toContain('send_to_session');
      expect(note).not.toContain('target_session_id');
    }
  });
});

describe('companion internal delivery after automation', () => {
  it.each(['canonical', 'routine'].flatMap(role => ['already-shadowed', 'shadowed-while-waiting'].map(timing => ({ role, timing }))))('preserves $role automation state when $timing', async ({ role, timing }) => {
    let shadowed = timing === 'already-shadowed';
    let baseline: string | null = 'saved-pi-route';
    const restore = vi.fn(async () => { baseline = null; });
    const reconcile = vi.fn(async () => undefined);
    const dbChain = { from: () => dbChain, where: () => dbChain,
      limit: async () => [{ role, botId: 'companion' }] };
    const h = botTaskDispatchHarness({ child: { permissionMode: 'auto', planModeEnabled: false } }, {}, {
      getDbClient: () => ({ drizzle: { select: () => dbChain } }),
      isShadowedCompanionSession, isCompanionShadowed: () => shadowed,
      scheduledModelScope: { restoreBeforeSend: restore }, reconcileBotModelRoute: reconcile,
      withSendToSessionLock: async (_id: string, send: () => Promise<unknown>) => { shadowed = true; return send(); },
    });
    expect(await h.dispatchBotSessionMessage({ targetSessionId: 'child', message: 'Late cloud input' }))
      .toMatchObject({ ok: false, errorCode: 'AGENT_NOT_READY' });
    expect(baseline).toBe('saved-pi-route');
    expect(restore).not.toHaveBeenCalled();
    expect(h.bootstrapped).toEqual([]);
    expect(h.sentTo).toEqual([]);
    if (timing === 'already-shadowed') expect(reconcile).not.toHaveBeenCalled();
  });

  it.each(['canonical', 'routine'].flatMap(role => ['live', 'queued'].map(path => ({ role, path }))))('rejects $role $path delivery when demoted during restoration', async ({ role, path }) => {
    let shadowed = false;
    const dbChain = { from: () => dbChain, where: () => dbChain,
      limit: async () => [{ role, botId: 'companion' }] };
    const enqueue = vi.fn(async () => undefined);
    const h = botTaskDispatchHarness({ child: { permissionMode: 'auto', planModeEnabled: false } }, {
      child: { id: 'child', agentKind: 'pi', isTurnRunning: () => false, getStatus: () => 'active', hasRecyclableProjectResourceDrift: () => false },
    }, {
      getDbClient: () => ({ drizzle: { select: () => dbChain } }),
      isShadowedCompanionSession, isCompanionShadowed: () => shadowed,
      scheduledModelScope: { restoreBeforeSend: async () => { shadowed = true; } },
      inputCoordinator: { ensureQueueRestored: async () => undefined, shouldQueueNewTurn: () => path === 'queued' },
      enqueueSendToSessionMessage: enqueue,
    });
    expect(await h.dispatchBotSessionMessage({ targetSessionId: 'child', message: 'Arrived during hand-over' }))
      .toMatchObject({ ok: false, errorCode: 'AGENT_NOT_READY' });
    expect(h.sentTo).toEqual([]);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it.each(['live', 'resumed'] as const)('rejects %s delivery demoted immediately before dispatch', async (path) => {
    let shadowed = false;
    const dbChain = { from: () => dbChain, where: () => dbChain,
      limit: async () => [{ role: 'canonical', botId: 'companion' }] };
    const h = botTaskDispatchHarness({ child: { permissionMode: 'auto', planModeEnabled: false } },
      path === 'live' ? { child: { id: 'child', agentKind: 'pi', isTurnRunning: () => false, getStatus: () => 'active', hasRecyclableProjectResourceDrift: () => false } } : {}, {
        getDbClient: () => ({ drizzle: { select: () => dbChain } }),
        isShadowedCompanionSession, isCompanionShadowed: () => shadowed,
        persistUserTurnMessage: async () => { shadowed = true; },
      });
    expect(await h.dispatchBotSessionMessage({ targetSessionId: 'child', message: 'Late cloud input' }))
      .toMatchObject({ ok: false, errorCode: 'AGENT_NOT_READY', message: 'shadowed' });
    expect(shadowed).toBe(true);
    expect(h.sentTo).toEqual([]);
    expect(h.sendOptions).toHaveLength(1);
    expect(h.bootstrapped).toHaveLength(path === 'resumed' ? 1 : 0);
  });

  it.each(['live', 'resumed'] as const)('restores before %s dispatch reads its model', async (path) => {
    const saved = { agentKind: 'pi' as const, model: 'saved-model', providerId: 'fixture-provider', effort: null, fastMode: false };
    let current = { ...saved, agentKind: 'codex' as 'codex' | 'pi', model: 'temporary-model' };
    let baseline: string | null = JSON.stringify({ ...saved, scopeId: 'automation' });
    const live: Record<string, object> = {};
    let dispatchedModel: string | undefined;
    const makeLive = () => ({ id: 'child', ...current, isTurnRunning: () => false, getStatus: () => 'active',
      hasRecyclableProjectResourceDrift: () => false,
      send: async () => { dispatchedModel = current.model; return { accepted: true }; } });
    if (path === 'live') live.child = makeLive();
    const scope = createScheduledModelScope({
      createId: () => 'unused', read: async () => ({ profile: current, baseline }),
      write: async (_id, value) => { baseline = value ? JSON.stringify(value) : null; },
      isBusy: () => false,
      apply: async (_id, route) => { current = { ...current, ...route } as typeof current; if (path === 'live') live.child = makeLive(); },
    });
    const h = botTaskDispatchHarness({ child: { permissionMode: 'auto', planModeEnabled: false } }, live, {
      scheduledModelScope: scope,
      maker: { getSession: (id: string) => live[id], getSessionMeta: async () => ({ id: 'child', ...current, workDir: '/tmp/fixture/child' }) },
      bootstrapSession: async (opts: Record<string, unknown>) => ({ session: { id: 'child', model: opts.model,
        send: async () => { dispatchedModel = String(opts.model); return { accepted: true }; } } }),
    });
    const result = await h.dispatchBotSessionMessage({ targetSessionId: 'child', message: 'Next owner message', clientId: 'cloud-room:next' });
    expect(result.ok).toBe(true);
    expect(dispatchedModel).toBe('saved-model');
    expect(baseline).toBeNull();
  });
});

it.each([
  { projectDir: '/selected-project', workingDir: '/tmp/checkout', useWorktree: false },
  { projectDir: '/selected-project', workingDir: '/tmp/checkout', useWorktree: true },
  { projectDir: null, workingDir: '/tmp/checkout', useWorktree: false },
  { projectDir: null, workingDir: '/tmp/checkout', useWorktree: true },
  { projectDir: null, workingDir: undefined, useWorktree: false },
])('preserves resolved membership during creation ($projectDir, cwd=$workingDir, worktree=$useWorktree)', async ({ projectDir, workingDir, useWorktree }) => {
  const executionDir = useWorktree ? '/repo/.cindy-worktrees/child' : workingDir ?? '/managed/dialogues/new-child';
  const workspaceKind = projectDir === null ? 'dialogue' : 'project';
  const row = { id: 'new-child', source: 'desktop', permissionMode: 'auto', planModeEnabled: false, workingDir: executionDir, workspaceKind };
  const open = vi.fn(async (_input: unknown, create: (row: object, guard: () => Promise<void>) => Promise<unknown>) =>
    ({ row, value: await create(row, async () => {}) }));
  const h = botTaskDispatchHarness({ 'new-child': row }, {}, {
    openSession: open,
    getSessionRowSnapshotStrict: async () => null,
    validateHandoffWorkingDir: async (dir: string) => ({ ok: true, dir }),
    broadcastSessionCreated: vi.fn(),
    worktreeManager: {},
    resolveFreshSourceBranch: vi.fn(),
    prepareHandoffWorktree: async () => ({ ok: true, sessionId: 'new-child', meta: { path: executionDir, baseRepo: '/repo' } }),
  });
  const result = await h.sendToSessionInternal({ dispatcherSessionId: 'source', message: 'Work',
    projectDir, workingDir, useWorktree, forceQueue: true });
  expect(result).toMatchObject({ ok: true, projectDir, workingDir: executionDir, workspaceKind });
  expect(open).toHaveBeenCalledWith(expect.objectContaining({ body: expect.objectContaining({
    projectDir, workingDir: workingDir === undefined ? '' : executionDir, workspaceKind,
  }) }), expect.any(Function));
  expect(h.bootstrapped[0]).toMatchObject({ projectDir, workingDir: executionDir });
  const probe = h.bootstrapped[0]?.isNewMakerTask as () => Promise<boolean>;
  await expect(probe()).resolves.toBe(workspaceKind === 'project');
});

it.each([
  { label: 'explicit base', params: { useWorktree: true, baseRef: ' origin/release/2.x ' }, ok: true },
  { label: 'default base', params: { useWorktree: true }, ok: true },
  { label: 'base without a worktree', params: { baseRef: 'release/2.x' }, ok: false },
  { label: 'malformed base', params: { useWorktree: true, baseRef: '--upload-pack=evil' }, ok: false },
  { label: 'unresolvable base', params: { useWorktree: true, baseRef: 'origin/gone' }, ok: false },
])('creates a local task worktree from the requested base and reports what took effect: $label', async ({ label, params, ok }) => {
  const prepare = vi.fn(async (_deps: unknown, _dispatcher: unknown, _dir: unknown, options?: { sourceRef?: string }) =>
    options?.sourceRef === 'origin/gone'
      ? { ok: false as const, message: 'no such ref' }
      : { ok: true as const, sessionId: 'new-child', staleBaseReason: options?.sourceRef ? 'fetch-failed' : undefined,
        meta: { path: '/repo/.cindy-worktrees/child', baseRepo: options?.sourceRef ? tmpdir() : '/repo',
          sourceBranch: options?.sourceRef ? `refs/remotes/${options.sourceRef}` : 'refs/remotes/origin/main' } });
  const open = vi.fn(async (input: { body: Record<string, unknown> }, create: (row: object, guard: () => Promise<void>) => Promise<unknown>) => {
    const row = { ...input.body, id: 'new-child', workspaceKind: 'project' };
    return { row, value: await create(row, async () => {}) };
  });
  const h = botTaskDispatchHarness({}, {}, {
    openSession: open, broadcastSessionCreated: vi.fn(), worktreeManager: {}, resolveFreshSourceBranch: vi.fn(),
    prepareHandoffWorktree: prepare,
  });
  const result = await h.sendToSessionInternal({ dispatcherSessionId: 'source', message: 'Work', forceQueue: true, ...params });
  if (!ok) {
    expect(result).toMatchObject({ ok: false, errorCode: label === 'unresolvable base' ? 'WORKTREE_UNAVAILABLE' : 'INVALID_ARGS' });
    if (label === 'unresolvable base') expect((result as { message: string }).message).toContain('base_ref "origin/gone"');
    else expect(prepare).not.toHaveBeenCalled();
    expect(prepare).toHaveBeenCalledTimes(label === 'unresolvable base' ? 1 : 0);
    expect(open).not.toHaveBeenCalled();
    return;
  }
  const explicit = label === 'explicit base';
  expect(prepare.mock.calls[0]?.[3]).toEqual(explicit ? { sourceRef: 'origin/release/2.x' } : undefined);
  expect(result).toMatchObject({ ok: true, wakeKind: 'created', worktreePath: '/repo/.cindy-worktrees/child',
    worktreeBaseRef: explicit ? 'refs/remotes/origin/release/2.x' : 'refs/remotes/origin/main',
    providerDeviceId: null });
  expect((result as { worktreeBaseStaleReason?: string }).worktreeBaseStaleReason).toBe(explicit ? 'fetch-failed' : undefined);
  expect((result as { worktreeTemporaryLocation?: true }).worktreeTemporaryLocation).toBe(explicit ? true : undefined);
  expect(result).not.toHaveProperty('providerDeviceInherited');
});

it.each([
  { kind: 'standalone', hostRouted: false, model: 'gemini-4-neon', effort: 'xhigh' },
  { kind: 'host-routed', hostRouted: true, model: 'xai/grok-4', effort: 'high' },
] as const)('creates a $kind ACP task and rejects invalid config before worktree allocation', async ({ hostRouted, model, effort }) => {
  const standaloneId = 'acp-plugin:antigravity:antigravity';
  const providerId = hostRouted ? `${standaloneId}@xai` : standaloneId;
  const engine = {
    key: 'antigravity:antigravity',
    providerId: standaloneId,
    ghostId: 'antigravity',
    harnessId: 'antigravity',
    name: 'Antigravity',
    availability: { state: 'available' },
    ...(hostRouted ? { hostModelRouting: { protocols: ['openai-responses'] } } : {}),
    models: hostRouted ? [] : [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' }],
    permissionModes: [{ id: 'default', displayName: 'Default' }, { id: 'bypassPermissions', displayName: 'Full access' }],
    defaultPermissionMode: 'default',
  };
  const prepareWorktree = vi.fn(async () => ({ ok: true, sessionId: 'acp-child', meta: { path: '/repo/.cindy-worktrees/acp-child', baseRepo: '/repo' } }));
  const open = vi.fn(async (input: { id?: string; body: Record<string, unknown> }, create: (row: object, guard: () => Promise<void>) => Promise<unknown>) => {
    const row = { ...input.body, fastMode: input.body.fastMode ?? input.body.carriedFastMode, id: input.id ?? 'acp-child', workspaceKind: 'project', workingDir: input.body.workingDir ?? '/tmp/fixture/source' };
    return { row, value: await create(row, async () => {}) };
  });
  const h = botTaskDispatchHarness({}, {}, {
    listPluginEngineViews: () => [engine],
    readLocalPluginHostCatalog: async () => ({
      providers: [{
        id: 'xai', name: 'xAI', source: 'builtin', connected: true,
        auth: { method: 'oauth', native: 'xai' }, agents: ['pi'],
        routing: { pi: { upstream: 'https://api.x.ai/v1', wireProtocol: 'openai-responses', authStrategy: 'oauth-passthrough' } },
        models: { pi: [{
          id: 'xai/grok-4', name: 'Grok 4', status: 'active', contextWindow: 128000,
          piApi: 'openai-responses', efforts: ['high'], defaultEffort: 'high',
        }] },
      }],
    }),
    openSession: open,
    broadcastSessionCreated: vi.fn(),
    worktreeManager: {},
    resolveFreshSourceBranch: vi.fn(),
    prepareHandoffWorktree: prepareWorktree,
  });

  const rejected = await h.sendToSessionInternal({
    dispatcherSessionId: 'source',
    message: 'Fix bug',
    useWorktree: true,
    execution: { agentKind: 'acp', providerId, model, effort: 'ultra' },
  });
  expect(rejected).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
  expect(prepareWorktree).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();

  const created = await h.sendToSessionInternal({
    dispatcherSessionId: 'source',
    message: 'Fix mobile QA ordering',
    execution: { agentKind: 'acp', providerId, model, effort },
  });
  expect(created).toMatchObject({
    ok: true,
    wakeKind: 'created',
    agentKind: 'acp',
    providerId,
    model,
    effort,
    fastMode: false,
  });
  expect(open).toHaveBeenCalledWith(expect.objectContaining({
    body: expect.objectContaining({
      agentKind: 'acp',
      providerId,
      model,
      effort,
      carriedFastMode: false,
    }),
  }), expect.any(Function));
  expect(h.bootstrapped[0]).toMatchObject({
    agentKind: 'acp',
    providerId,
    model,
    effort,
    fastMode: false,
  });
});

describe('idle forwarded request authorization', () => {
  it.each([false, true])('reports forced steer queueing only when blocked=%s', async blocked => {
    const h = botTaskDispatchHarness({ child: { permissionMode: 'auto', planModeEnabled: false } }, {
      child: { id: 'child', agentKind: 'claude-code', isTurnRunning: () => false },
    }, {
      attemptHandoffSteer,
      inputCoordinator: { ensureQueueRestored: async () => {}, shouldQueueNewTurn: () => blocked },
    });
    const result = await h.sendToSessionInternal({
      targetSessionId: 'child', dispatcherSessionId: 'sender', message: 'Follow up', delivery: 'steer', forceQueue: true,
    });
    expect(result).toMatchObject({ ok: true, wakeKind: 'queued', queuedMessageId: expect.any(String) });
    if (blocked) expect(result).toMatchObject({ steerFallbackReason: 'INPUT_BOUNDARY_BUSY' });
    else expect(result).not.toHaveProperty('steerFallbackReason');
  });

  it.each((['send_to_session', 'plugin'] as const).flatMap(source => [
    ...([undefined, 'lead', 'worker'] as const).flatMap(role =>
      [false, true].map(forceQueue => ({ source, role, forceQueue, engine: 'claude-code' as const, grouped: true }))),
    ...(['lead', 'worker'] as const).map(role => ({ source, role, forceQueue: false, engine: 'codex' as const, grouped: true })),
    { source, role: 'lead' as const, forceQueue: false, engine: 'codex' as const, grouped: false },
  ]))('routes $source quota to its group (role=$role, queued=$forceQueue, engine=$engine, grouped=$grouped)', async (
    { source, role, forceQueue, engine, grouped },
  ) => {
    const id = 'recipient';
    const text = 'Follow up on the open change';
    const origin = { kind: 'session', senderSessionId: 'sender', displayText: text } as const;
    const sourcePlugin = { pluginId: 'github', name: 'GitHub' };
    const runtime = {
      id, instanceId: 'recipient-runtime', agentKind: engine, getTurnGeneration: () => 1,
      getStatus: () => 'active', isTurnRunning: () => false,
      stablePermissionModeState: { mode: 'auto', generation: 0 },
      stablePlanModeState: { enabled: false, generation: 0 },
    };
    const persist = vi.fn<AgentInputCoordinatorDeps['createUserMessage']>(async () => ({}) as Awaited<ReturnType<AgentInputCoordinatorDeps['createUserMessage']>>);
    const sent = Promise.withResolvers<void>();
    const dispatch = vi.fn<AgentInputCoordinatorDeps['sendToAgent']>(async (sid, _message, _createOpts, opts) => {
      opts.onVendorTurnReserved?.(1);
      const write = opts.persistUserMessage!;
      await persistQueued(sid, write);
      return { kind: 'session-dispatch', source: 'test', dispatched: true };
    });
    async function persistQueued(sid: string, write: NonNullable<Parameters<typeof dispatch>[3]['persistUserMessage']>) {
      write.onPersisting?.();
      await persist(sid, { clientId: write.clientId, role: 'user', content: write.content });
      await write.onPersisted?.();
    }
    const group = vi.fn();
    const coordinator = new AgentInputCoordinator({
      closeSessionForRebuild: async () => {},
      sendToAgent: dispatch, steerToAgent: async () => {}, abortSession: async () => {},
      createUserMessage: persist, touchUserSend: async () => {}, emitProjection: () => {},
      onDispatchedUserTurn: () => sent.resolve(),
      isTurnRunning: () => false, hasPendingInteraction: () => false,
      getAgentKind: () => engine, getSdkSessionId: async () => 'native',
      getTurnGeneration: runtime.getTurnGeneration, getTurnSessionIdentity: () => directRuntime,
      providerGroupSwitchCandidate: (_sid, signals) => grouped ? providerGroupSwitchCause(signals, 'run') : null,
      onUsageLimitedTurnError: group,
    });
    const buildItem = async (input: Pick<AgentInputQueuedMessage, 'clientId' | 'origin' | 'sourcePlugin' | 'autoReviewUserText'>
      & { message: string }): Promise<AgentInputQueuedMessage> => ({
      clientId: input.clientId, text: input.message, persistedContent: input.message,
      model: 'claude-fixture', effort: '', workingDir: '/fixture', permissionMode: 'auto',
      createOpts: { agentKind: 'claude-code', model: 'claude-fixture', workingDir: '/fixture', orcaRole: role },
      chatMessage: { clientId: input.clientId, role: 'user', content: input.message, createdAt: '2026-12-04T00:00:00Z' },
      origin: input.origin, sourcePlugin: input.sourcePlugin, autoReviewUserText: input.autoReviewUserText,
    });
    const row = { id, orcaRole: role, permissionMode: 'auto', planModeEnabled: false };
    const directRuntime = grouped ? runtime : {
      ...runtime,
      async send(_message: unknown, opts: SendOptions & { onAccepted?: () => Promise<void>; onDispatching?: () => void }) {
        await opts.onAccepted?.();
        opts.onDispatching?.();
        if (opts.throwOnStartFailure) throw new Error('turn/start failed: HTTP 429: rate limit exceeded');
        return { accepted: true };
      },
    };
    const h = botTaskDispatchHarness({ [id]: row }, { [id]: directRuntime }, {
      inputCoordinator: coordinator, assertDesktopSendDispatched, buildSessionControlInputItem: buildItem,
      persistUserTurnMessage: persist,
      sessionQueueOriginForDispatcher: () => source === 'plugin' ? undefined : origin,
      enqueueSendToSessionMessage: async (input: Parameters<typeof buildItem>[0]) => coordinator.enqueue(id, await buildItem(input)),
    });
    const receipt = source === 'plugin' && !forceQueue
      ? await createGhostAgentTurnRunner({
          readSessionMeta: async () => ({ ...runtime, agentDeviceId: 'member-a' }), admitLocalSession: async () => {},
          readPluginName: () => sourcePlugin.name, send: h.sendToSessionInternal, readLatestAssistant: async () => undefined,
          forkSessionAtMessage: async () => { throw new Error('unexpected fork'); }, broadcastSessionCreated: () => {},
        })({ ghostId: sourcePlugin.pluginId, ghostVersion: '1', sourceSessionId: id, mode: 'continue', prompt: text, persistedContent: text })
      : await h.sendToSessionInternal({ targetSessionId: id, message: text, forceQueue,
          ...(source === 'plugin' ? { sourcePlugin } : { dispatcherSessionId: 'sender', autoReviewUserText: { kind: 'agent-request' } }) });
    expect(receipt).toMatchObject({ ok: true });
    if (forceQueue) await sent.promise;
    if (grouped) expect(h.sentTo.length + dispatch.mock.calls.length).toBe(1);
    expect(persist).toHaveBeenCalledOnce();
    coordinator.onTurnEvent(id, 'error', 'Weekly usage limit reached', { sdkError: 'rate_limit' },
      { sessionInstanceId: runtime.instanceId, sessionTurnGeneration: 1 });
    if (engine === 'codex') {
      expect(group).not.toHaveBeenCalled();
      expect(coordinator.getProjection(id)).toMatchObject({ error: 'Weekly usage limit reached', recovery: null });
      expect(coordinator.getProjection(id).autoResumePending).toBeFalsy();
      expect(dispatch).not.toHaveBeenCalled();
    } else {
      expect(group).toHaveBeenCalledOnce();
      expect(coordinator.getProjection(id).autoResumePending?.groupSwitchPending?.cause).toBe('usage-limit');
    }
    coordinator.onSessionClosed(id);
  });

  it.each([
    ['created', 'accepted'], ['already-active', 'accepted'], ['already-active', 'rejected'],
  ] as const)('retains quota recovery only for dispatched input (%s, %s)', async (wakeKind, outcome) => {
    const id = 'child';
    const row = { id, permissionMode: 'auto', planModeEnabled: false };
    const origin = { kind: 'session', senderSessionId: 'parent', displayText: 'inspect fixtures' };
    const userText = { kind: 'agent-request' };
    const runtime = { id, agentKind: 'codex', getTurnGeneration: () => 4, isTurnRunning: () => false,
      getStatus: () => 'active', stablePermissionModeState: { mode: 'auto' }, stablePlanModeState: { enabled: false } };
    if (outcome === 'rejected') {
      Object.assign(runtime, {
        agentKind: 'pi',
        hasRecyclableProjectResourceDrift: () => false,
        send: async (_message: unknown, opts: SessionSendOptions) => {
          await opts.onAccepted?.();
          opts.onDispatching?.();
          return { accepted: false, reason: 'provider-rejected-before-dispatch',
            diagnostic: 'pi-retry-history-unavailable', upstreamStatus: 503 };
        },
      });
    }
    const events: string[] = [];
    const revoke = vi.fn(() => { events.push('revoke'); });
    const capture = vi.fn(() => { events.push('dispatch'); return revoke; });
    const h = botTaskDispatchHarness({ child: row }, { child: runtime }, {
      assertDesktopSendDispatched,
      openSession: async () => ({ row, value: { session: runtime } }),
      getSessionRowSnapshotStrict: async () => row,
      broadcastSessionCreated: () => {},
      sessionQueueOriginForDispatcher: () => origin,
      inputCoordinator: { ensureQueueRestored: async () => {}, shouldQueueNewTurn: () => false,
        getInputAbortSignal: () => new AbortController().signal, rememberDirectSessionInput: capture },
      persistUserTurnMessage: async () => { events.push('persist'); },
      buildSessionControlInputItem: async (input: object) => ({ ...input, createOpts: {} }),
    });
    const result = await h.sendToSessionInternal({ message: 'inspect fixtures', autoReviewUserText: userText,
      ...(wakeKind === 'created' ? { createDefaults: { agentKind: 'codex', model: 'fixture',
        workingDir: '/tmp/fixture', permissionMode: 'auto' } } : { targetSessionId: id }),
    });
    if (outcome === 'rejected') {
      expect(result).toMatchObject({ ok: false, errorCode: 'INTERNAL',
        message: expect.stringMatching(/\[PI_RETRY_HISTORY_UNAVAILABLE\].*status 503/) });
      expect(events).toEqual(['persist', 'dispatch', 'revoke']);
      expect(h.touchSessionActivityInDb).not.toHaveBeenCalled();
      expect(h.ackSessionTurnEndedDurable).not.toHaveBeenCalled();
    } else {
      expect(result).toMatchObject({ ok: true, wakeKind });
      expect(events).toEqual(['persist', 'dispatch']);
    }
    expect(capture).toHaveBeenCalledWith(runtime, 4, expect.objectContaining({
      origin, autoReviewUserText: userText, targetSessionId: id, message: 'inspect fixtures',
    }), expect.any(AbortSignal), { permissionMode: 'auto', planMode: false });
  });

  it('tags Smart Routing modelGroupInputs on direct send_to_session recovery items', async () => {
    const id = 'routed-direct-child';
    const row = { id, source: 'user', agentKind: 'codex', model: 'gpt-6', providerId: 'openai',
      permissionMode: 'auto', planModeEnabled: false };
    const runtime = {
      id, agentKind: 'codex', remoteHostId: null, isTurnRunning: () => false, getStatus: () => 'active',
      getTurnGeneration: () => 2,
      stablePermissionModeState: { mode: 'auto', generation: 0 },
      stablePlanModeState: { enabled: false, generation: 0 },
    };
    const modelGroupInputs = new WeakMap<object, 'enabled' | 'disabled'>();
    const tagStart = registerSource.indexOf('  async function tagDirectSessionModelGroupInput(');
    const tagEnd = registerSource.indexOf('\n  async function tagDirectSessionBotFallbackInput(', tagStart);
    expect(tagStart).toBeGreaterThanOrEqual(0);
    expect(tagEnd).toBeGreaterThan(tagStart);
    let autoSwitch = true;
    let binding: { selection: { id: string } } | null = { selection: { id: 'auto:openai' } };
    const readModeStart = registerSource.indexOf('  async function isModelGroupAutoSwitchEnabledForSelection(');
    const readModeEnd = registerSource.indexOf('  async function activeModelGroupBinding(', readModeStart);
    expect(readModeStart).toBeGreaterThanOrEqual(0);
    expect(readModeEnd).toBeGreaterThan(readModeStart);
    let routeLoaded = false;
    const refresh = vi.fn(async () => { routeLoaded = true; });
    const compiledTag = ts.transpileModule(
      `${registerSource.slice(readModeStart, readModeEnd)}
       ${registerSource.slice(tagStart, tagEnd)}
       return tagDirectSessionModelGroupInput;`,
      { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
    ).outputText;
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const tagDirectSessionModelGroupInput = new Function(
      'getSessionRowSnapshot', 'isModelGroupRecoverySource', 'recoveryModelGroupBinding',
      'modelGroupInputs', 'modelGroupAutoSwitchFor', 'readModelGroupsConfigForSelected',
      'findModelGroupRoute', 'refreshAutoModelGroupRoutes', compiledTag,
    )(
      async () => row,
      (source: string | null | undefined) => source !== 'review',
      async () => binding,
      modelGroupInputs,
      (config: { routeLoaded: boolean }) => config.routeLoaded && autoSwitch,
      () => ({ routeLoaded }),
      (config: { routeLoaded: boolean }) => config.routeLoaded,
      refresh,
    ) as (sessionId: string, createOpts: object) => Promise<void>;

    const captured: Array<{ createOpts: object }> = [];
    const origin = { kind: 'session', senderSessionId: 'source', displayText: 'follow up' };
    const h = botTaskDispatchHarness({ [id]: row }, { [id]: runtime }, {
      assertDesktopSendDispatched,
      sessionQueueOriginForDispatcher: () => origin,
      inputCoordinator: {
        ensureQueueRestored: async () => {}, shouldQueueNewTurn: () => false,
        getInputAbortSignal: () => new AbortController().signal,
        rememberDirectSessionInput: (_runtime: object, _gen: number, item: { createOpts: object }) => {
          captured.push(item);
          return () => {};
        },
      },
      persistUserTurnMessage: async () => {},
      buildSessionControlInputItem: async (input: object) => ({ ...input, createOpts: { model: 'gpt-6' } }),
      tagDirectSessionModelGroupInput,
    });
    await h.sendToSessionInternal({
      targetSessionId: id, message: 'follow up', autoReviewUserText: { kind: 'agent-request' },
    });
    expect(captured).toHaveLength(1);
    expect(modelGroupInputs.get(captured[0].createOpts)).toBe('enabled');
    expect(refresh).toHaveBeenCalledExactlyOnceWith({ waitRemote: true });

    const scriptCaptured: Array<{ createOpts: object }> = [];
    const scriptRow = { id: 'script-child', source: 'desktop', agentKind: 'codex', model: 'gpt-6', providerId: 'openai',
      permissionMode: 'auto', planModeEnabled: false };
    const scriptRuntime = { ...runtime, id: 'script-child', send: vi.fn(async (_m: unknown, o?: { onAccepted?: () => Promise<void>; onDispatching?: () => void }) => {
      await o?.onAccepted?.(); o?.onDispatching?.(); return { accepted: true };
    }) };
    const scriptHarness = botTaskDispatchHarness({ 'script-child': scriptRow }, { 'script-child': scriptRuntime }, {
      assertDesktopSendDispatched,
      openSession: async () => ({ row: scriptRow, value: { session: scriptRuntime } }),
      getSessionRowSnapshotStrict: async () => scriptRow,
      broadcastSessionCreated: () => {},
      sessionQueueOriginForDispatcher: () => undefined,
      inputCoordinator: {
        ensureQueueRestored: async () => {}, shouldQueueNewTurn: () => false,
        getInputAbortSignal: () => new AbortController().signal,
        rememberDirectSessionInput: (_runtime: object, _gen: number, item: { createOpts: object }) => {
          scriptCaptured.push(item);
          return () => {};
        },
      },
      persistUserTurnMessage: async () => {},
      buildSessionControlInputItem: async (input: object) => ({ ...input, createOpts: { model: 'gpt-6' } }),
      tagDirectSessionModelGroupInput,
    });
    await scriptHarness.sendToSessionInternal({
      message: 'merge PR #662',
      autoReviewUserText: { kind: 'agent-request' },
      createDefaults: { agentKind: 'codex', model: 'gpt-6', workingDir: '/tmp/fixture', permissionMode: 'auto' },
    });
    expect(scriptCaptured).toHaveLength(1);
    expect(modelGroupInputs.get(scriptCaptured[0].createOpts)).toBe('enabled');

    autoSwitch = false;
    await tagDirectSessionModelGroupInput(id, captured[0].createOpts);
    expect(modelGroupInputs.get(captured[0].createOpts)).toBe('disabled');

    binding = null;
    await tagDirectSessionModelGroupInput(id, captured[0].createOpts);
    expect(modelGroupInputs.has(captured[0].createOpts)).toBe(false);
  });

  it('routes createDefaults sessions through modelGroup and preserves scheduler origin with direct recovery', async () => {
    const origin = { kind: 'scheduler', scheduleId: 'sched-xdt', scheduleName: 'XDT PR 自动审核' };
    const openedBodies: Array<Record<string, unknown>> = [];
    const bootstrappedOpts: Array<Record<string, unknown>> = [];
    const persistedMeta: Array<Record<string, unknown>> = [];
    const pinned: Array<[string, string, string | undefined]> = [];
    const capturedRecovery: Array<{ origin?: unknown; createOpts: object }> = [];
    const taggedSessions: string[] = [];

    const prepare = vi.fn(async () => ({
      token: 'mg-token-1',
      route: {
        agentKind: 'cc',
        model: 'claude-sonnet-5-5',
        providerId: 'anthropic',
        effort: 'xhigh',
        fastMode: false,
        agentDeviceId: null,
        accountId: 'acct-1',
      },
    }));

    const directSendOpts: Array<Record<string, unknown>> = [];
    const runtime = {
      id: 'script-child', agentKind: 'claude-code', remoteHostId: null,
      isTurnRunning: () => false, getStatus: () => 'active', getTurnGeneration: () => 1,
      stablePermissionModeState: { mode: 'bypassPermissions', generation: 0 },
      stablePlanModeState: { enabled: false, generation: 0 },
      send: async (_msg: unknown, opts: { onAccepted?: () => Promise<void>; onDispatching?: () => void } & Record<string, unknown>) => {
        directSendOpts.push(opts);
        await opts.onAccepted?.();
        opts.onDispatching?.();
        return { accepted: true };
      },
    };

    const h = botTaskDispatchHarness({}, {}, {
      assertDesktopSendDispatched,
      modelGroupSessionStart: { prepare },
      pinRoutedLocalSource: async (sessionId: string, providerId: string, accountId?: string) => {
        pinned.push([sessionId, providerId, accountId]);
      },
      sessionQueueOriginForDispatcher: (input: { explicitOrigin?: unknown }) => input.explicitOrigin,
      openSession: async (input: { body: Record<string, unknown> }, create: (row: Record<string, unknown>, guard: () => Promise<void>) => Promise<unknown>) => {
        openedBodies.push(input.body);
        const row = { id: 'script-child', ...input.body };
        return { row, value: await create(row, async () => {}) };
      },
      bootstrapSession: async (opts: Record<string, unknown>) => {
        bootstrappedOpts.push(opts);
        return { session: runtime };
      },
      persistUserTurnMessage: async (_sid: string, msg: { agentMeta?: Record<string, unknown> }) => {
        if (msg.agentMeta) persistedMeta.push(msg.agentMeta);
      },
      broadcastSessionCreated: () => {},
      inputCoordinator: {
        ensureQueueRestored: async () => {}, shouldQueueNewTurn: () => false,
        getInputAbortSignal: () => new AbortController().signal,
        rememberDirectSessionInput: (_rt: object, _gen: number, item: { origin?: unknown; createOpts: object }) => {
          capturedRecovery.push(item);
          return () => {};
        },
      },
      buildSessionControlInputItem: async (input: object) => ({ ...input, createOpts: {} }),
      tagDirectSessionModelGroupInput: async (sessionId: string) => { taggedSessions.push(sessionId); },
    });

    const res = await h.sendToSessionInternal({
      message: 'check PR #662',
      title: 'XDT PR #662 合入收尾',
      origin,
      modelGroup: 'group-worker',
      autoReviewUserText: { kind: 'agent-request' },
      createDefaults: {
        agentKind: 'codex',
        model: '',
        providerId: null,
        workingDir: '/tmp/xdt-ops',
        workspaceKind: 'project',
        projectDir: '/tmp/xdt',
        permissionMode: 'bypassPermissions',
        modelGroupLocalOnly: true,
      },
    });

    expect(res).toMatchObject({
      ok: true,
      targetSessionId: 'script-child',
      agentKind: 'claude-code',
      wakeKind: 'created',
      modelGroup: 'group-worker',
    });
    expect(prepare).toHaveBeenCalledWith('group-worker', {
      keptModelName: 'codex',
      scheduled: true,
      localOnly: true,
    });
    expect(openedBodies[0]).toMatchObject({
      agentKind: 'cc',
      model: 'claude-sonnet-5-5',
      providerId: 'anthropic',
      effort: 'xhigh',
    });
    expect(bootstrappedOpts[0]).toMatchObject({ modelGroupStart: 'mg-token-1' });
    expect(pinned).toEqual([['script-child', 'anthropic', 'acct-1']]);
    expect(persistedMeta[0]).toMatchObject({ origin });
    expect(directSendOpts[0]).toMatchObject({ origin });
    expect(capturedRecovery).toHaveLength(1);
    expect(capturedRecovery[0]?.origin).toEqual(origin);
    expect(taggedSessions).toEqual(['script-child']);

    prepare.mockResolvedValueOnce({ token: 'mg-token-empty' } as never);
    const unavailable = await h.sendToSessionInternal({
      message: 'check PR #663',
      origin,
      modelGroup: 'group-worker',
      autoReviewUserText: { kind: 'agent-request' },
      createDefaults: {
        agentKind: 'codex',
        model: '',
        providerId: null,
        workingDir: '/tmp/xdt-ops',
        permissionMode: 'bypassPermissions',
      },
    });
    expect(unavailable).toMatchObject({ ok: false, errorCode: 'PROVIDER_ROUTE_UNAVAILABLE' });
  });

  it.each(['opening', 'queueing', 'current'] as const)('checks the inbox owner during task %s', async stage => {
    const row = { id: 'new-child', permissionMode: 'default', planModeEnabled: false };
    let current = true;
    const assertCurrent = () => {
      if (!current) throw new Error('OWNER_CHANGED');
    };
    const enqueue = vi.fn(async (input: { assertDispatchCurrent?: () => void }) => {
      if (stage === 'queueing') current = false;
      input.assertDispatchCurrent?.();
    });
    const bootstrap = vi.fn(async () => ({ session: { id: row.id } }));
    const h = botTaskDispatchHarness({ 'new-child': row }, {}, {
      openSession: async (input: { assertCurrent?: () => void }, create: (row: object, guard: () => void) => Promise<unknown>) => {
        await Promise.resolve();
        if (stage === 'opening') current = false;
        input.assertCurrent?.();
        return { row, value: await create(row, () => input.assertCurrent?.()) };
      },
      bootstrapSession: bootstrap,
      noteSharedChannelSession: async () => {},
      enqueueSendToSessionMessage: enqueue,
      broadcastSessionCreated: vi.fn(),
    });
    const result = await h.sendToSessionInternal({
      message: 'Inbox input', title: 'Message from a test peer', clientId: 'peer-inbox:message:2',
      peerInbox: { messageId: 'message' }, assertDispatchCurrent: assertCurrent,
      createDefaults: { agentKind: 'codex', model: 'fixture', workingDir: '/tmp/fixture', permissionMode: 'default' },
    });
    if (stage === 'current') {
      expect(result).toMatchObject({ ok: true, targetSessionId: row.id });
    } else {
      expect(result).toMatchObject({ ok: false, message: 'OWNER_CHANGED' });
    }
    if (stage === 'opening') {
      expect(bootstrap).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
    } else {
      expect(enqueue).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        clientId: 'peer-inbox:message:2', assertDispatchCurrent: assertCurrent,
      }));
    }
  });

  it('queues the first verified request of a newly created task', async () => {
    const broadcast = vi.fn();
    const refineTitle = vi.fn();
    const row = { id: 'new-child', permissionMode: 'auto', planModeEnabled: false };
    const events: string[] = [];
    const beforeLocalTaskDispatch = vi.fn(async () => {
      await Promise.resolve();
      events.push('linked');
    });
    const enqueue = vi.fn(async (input: { onAccepted?: () => Promise<void> }) => {
      events.push('queued');
      await input.onAccepted?.();
    });
    const h = botTaskDispatchHarness({ 'new-child': row }, {}, {
      openSession: async (_input: unknown, create: (row: object, guard: () => Promise<void>) => Promise<unknown>) =>
        ({ row, value: await create(row, async () => {}) }),
      enqueueSendToSessionMessage: enqueue,
      broadcastSessionCreated: broadcast,
      refineCreatedTaskTitle: refineTitle,
    });
    const receipt = { kind: 'agent-request', request: {
      userText: 'Inspect fixtures', sessionId: 'owner', clientId: 'u1', ownerVerified: true } };
    expect(await h.sendToSessionInternal({ message: 'envelope', autoReviewUserText: receipt, beforeLocalTaskDispatch,
      createDefaults: { agentKind: 'codex', model: 'fixture', workingDir: '/tmp/fixture', permissionMode: 'auto' },
    })).toMatchObject({ ok: true, targetSessionId: 'new-child', wakeKind: 'created' });
    expect(beforeLocalTaskDispatch).toHaveBeenCalledExactlyOnceWith('new-child');
    expect(events).toEqual(['linked', 'queued']);
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ targetSessionId: 'new-child', autoReviewUserText: receipt }));
    expect(refineTitle).toHaveBeenCalledExactlyOnceWith('new-child', 'envelope', { initialTitle: 'envelope' });
    expect(h.sendOptions).toHaveLength(0);
    expect(broadcast).toHaveBeenCalledWith('new-child');
    expect(broadcast).toHaveBeenCalledTimes(1);
  });
  it.each([
    ['live', 'agent-request'], ['resumed', 'agent-request'],
    ['live', 'delegated-continuation'], ['resumed', 'delegated-continuation'],
  ] as const)('%s dispatch distinguishes %s from an authorization continuation', async (path, kind) => {
    const live: Record<string, object> = path === 'live' ? { child: {
      id: 'child', agentKind: 'claude-code', remoteHostId: null,
      isTurnRunning: () => false, getStatus: () => 'active',
    } } : {};
    const h = botTaskDispatchHarness({ child: { permissionMode: 'auto', planModeEnabled: false } }, live);
    const result = await h.delegationDispatch({
      targetSessionId: 'child', message: 'Inspect only.', clientId: 'forwarded-inspection',
      autoReviewUserText: { kind, request: { userText: 'Inspect only.', sessionId: 'source', clientId: 'new-owner-input' } },
    });
    expect(result).toMatchObject({ ok: true, wakeKind: path === 'live' ? 'already-active' : 'resumed' });
    expect(h.sendOptions).toHaveLength(1);
    const opts = h.sendOptions[0];
    expect(opts[AUTO_REVIEW_SOURCE_CONTENT]).toBe('');
    if (kind === 'agent-request') {
      expect(opts[AUTO_REVIEW_USER_INTENT]).toBe('');
      expect(opts[AUTO_REVIEW_DELEGATED_CONTINUATION]).toBeUndefined();
      expect(h.readAutoReviewHistory).not.toHaveBeenCalled();
    } else {
      expect(opts[AUTO_REVIEW_USER_INTENT]).toContain('You may deploy.');
      expect(opts[AUTO_REVIEW_DELEGATED_CONTINUATION]).toBe(true);
      expect(h.readAutoReviewHistory).toHaveBeenCalledWith('child');
    }
  });

  it.each(['live', 'resumed'] as const)('%s dispatch keeps a verified owner relay on the durable input path', async path => {
    const live: Record<string, object> = path === 'live' ? { child: {
      id: 'child', agentKind: 'claude-code', remoteHostId: null,
      isTurnRunning: () => false, getStatus: () => 'active',
    } } : {};
    const h = botTaskDispatchHarness({ child: { permissionMode: 'auto', planModeEnabled: false } }, live);
    await h.delegationDispatch({
      targetSessionId: 'child', message: 'envelope', clientId: 'verified-relay',
      autoReviewUserText: { kind: 'agent-request', request: {
        userText: 'Submit the PR.', sessionId: 'source', clientId: 'owner-input', ownerVerified: true } },
    });
    expect(h.scope.enqueueSendToSessionMessage).toHaveBeenCalledWith(expect.objectContaining({
      targetSessionId: 'child', autoReviewUserText: { kind: 'agent-request', request: {
        userText: 'Submit the PR.', sessionId: 'source', clientId: 'owner-input', ownerVerified: true } },
    }));
    expect(h.sendOptions).toHaveLength(0);
    expect(h.readAutoReviewHistory).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'same account', choice: 'low', expected: 'low' },
    { label: 'another account without an effort default during provisioning', choice: 'low', worktree: true, expected: 'low' },
    { label: 'parent previously clamped to medium', choice: 'low', parentEffort: 'medium', expected: 'low' },
    { label: 'legacy task choice without a stored level', choice: 'legacy', expected: 'low' },
    { label: 'target with a higher minimum', choice: 'low', supported: ['medium', 'high'], expected: 'medium' },
    { label: 'source default only', expected: 'high' },
    { label: 'merged route without a default or task override', worktree: true, expected: 'low' },
    { label: 'explicit group', choice: 'low', modelGroup: 'other', expected: 'high' },
  ])('inherits only the task effort on implicit local routing: $label', async ({ choice, worktree, supported, modelGroup, parentEffort, expected }) => {
    const parent = { id: 'parent', agentKind: 'codex' as const, model: 'gpt-6', providerId: 'openai',
      effort: parentEffort ?? 'low', fastMode: false, permissionMode: 'auto', planModeEnabled: false };
    const selection = { type: 'route' as const, id: 'frontline' };
    const accountId = worktree ? 'second' : 'first';
    const route = worktree ? { parent: { id: 'merged', name: 'OpenAI' } } : { effort: 'high' };
    const bind = vi.fn<ModelGroupSessionStartPorts['bind']>();
    const start = createModelGroupSessionStart({
      resolve: async ({ context }) => ({
        outcome: 'routed', groupName: 'Daily', modelName: parent.model, sourceName: accountId,
        why: 'order', quota: null, trace: [], decisionId: 'pick',
        route: { agentKind: parent.agentKind, providerId: parent.providerId, model: parent.model, accountId,
          effort: resolveModelGroupCandidateEffort(route, {}, supported ?? ['low', 'high'], context) },
      }),
      bind, commit: vi.fn(), writeNote: vi.fn(), t: key => key, locale: () => 'en',
      locationName: () => 'Local', now: () => 1, createToken: () => 'token',
    });
    const dbChain = { from: () => dbChain, innerJoin: () => dbChain, where: () => dbChain, limit: async () => [parent] };
    const pinRoutedLocalSource = vi.fn();
    let child: ReturnType<typeof sessionCreateToRow>;
    const openSession = vi.fn(async ({ body }: { body: SessionOpenBody }, create?: (row: object, guard: () => void) => Promise<unknown>) => {
      child = sessionCreateToRow('child', body, 1);
      return { row: child, value: await create?.(child, () => {}) };
    });
    const h = botTaskDispatchHarness({ parent }, {}, {
      getDbClient: () => ({ drizzle: { select: () => dbChain, update: () => ({ set: () => ({ where: async () => {} }) }) } }),
      getSessionRowSnapshot: async (id: string) => id === 'parent' ? parent : child,
      maker: { getSession: () => undefined, getSessionMeta: async (id: string) => ({ ...(id === 'parent' ? parent : child), workDir: '/repo' }) },
      activeModelGroupBinding: async () => ({ selection, pickedKey: 'first', at: 1,
        ...(choice ? { taskEffort: true, taskEffortLevel: choice === 'legacy' ? undefined : choice } : {}) }),
      modelGroupSessionStart: start, isModelGroupAutoSwitchEnabledForSelection: async () => false,
      pinRoutedLocalSource, openSession, broadcastSessionCreated: vi.fn(),
      randomUUID: () => 'child', worktreeManager: {}, resolveHandoffBaseRepo: async () => ({ baseRepo: '/repo' }),
      handoffProvisioningHolder: worktree ? { beginProvisioning: async () => ({ state: 'provisioning' }), isBlocked: () => false } : null,
      awaitAgentInputQueueSnapshotPersistence: async () => {},
    });
    const result = await h.sendToSessionInternal({
      dispatcherSessionId: 'parent', title: 'Child', message: 'Delegate', useWorktree: worktree, modelGroup,
    });
    expect(result).toMatchObject({ ok: true, targetSessionId: 'child', modelGroup: modelGroup ?? selection.id, effort: expected });
    expect(openSession.mock.calls[0]![0].body.effort).toBe(expected);
    expect(pinRoutedLocalSource).toHaveBeenCalledWith('child', 'openai', accountId);
    if (!worktree) {
      expect(h.bootstrapped[0]).toMatchObject({ effort: expected, modelGroupStart: 'token' });
      start.attach('child', 'token');
    }
    const [id, group, pickedKey, options] = bind.mock.calls[0]!;
    expect([id, group.id]).toEqual(['child', modelGroup ?? selection.id]);
    if (choice && !modelGroup) {
      expect(options).toEqual({ taskEffort: true, taskEffortLevel: 'low' });
      const model = { agentKind: parent.agentKind, model: parent.model, providerId: parent.providerId };
      const decision = await evaluateModelGroupBeforeSend({
        readBinding: () => ({ selection: group, pickedKey, at: 1,
          taskEffort: options?.taskEffort ? true : undefined, taskEffortLevel: options?.taskEffortLevel }),
        config: () => ({ routes: [{ id: group.id, name: 'Daily', strategy: 'order', effort: 'high',
          candidates: [{ ...model, accountId }, { ...model, accountId: 'replacement' }] }] }),
        candidateFacts: async (groupRoute, context) => groupRoute.candidates.map(candidate => ({
          available: candidate.accountId !== accountId, modelName: model.model, sourceName: candidate.accountId!, windows: null,
          effort: resolveModelGroupCandidateEffort(groupRoute, candidate, ['low', 'high'], context),
        })),
        now: () => 2,
      }, id, { ...model, source: 'desktop', effort: expected });
      expect(decision).toMatchObject({ action: 'switch', crossAccount: true, target: { accountId: 'replacement', effort: 'low' } });
    } else {
      expect(options).toBeUndefined();
    }
  });

  it('inherits dispatcher local model group on send_to_session create and fails closed when explicit modelGroup is unavailable', async () => {
    const parentRow = {
      id: 'parent-1',
      title: 'Parent',
      agentKind: 'codex',
      model: 'gpt-6',
      providerId: 'openai',
      effort: 'medium',
      fastMode: false,
      permissionMode: 'auto',
      planModeEnabled: false,
    };
    const childRow = {
      id: 'child-mg',
      workspaceKind: 'project',
      workingDir: '/tmp/fixture/parent-1',
      model: 'gpt-6',
      effort: 'high',
      fastMode: false,
      providerId: 'openai',
      agentDeviceId: null,
      permissionMode: 'auto',
      planModeEnabled: false,
    };
    const dbChain = {
      from: () => dbChain,
      innerJoin: () => dbChain,
      where: () => dbChain,
      limit: async () => [parentRow],
    };
    const prepare = vi.fn(async (groupId: string) => groupId === 'empty-group'
      ? { token: 'mg-unavailable-token' }
      : {
          token: 'mg-start-token',
          route: {
            agentKind: 'codex' as const,
            model: 'gpt-6',
            providerId: 'openai',
            accountId: 'second',
            effort: 'medium',
            agentDeviceId: null,
          },
        });
    const prepareHandoffWorktree = vi.fn(async () => ({ ok: false, message: 'worktree fixture' }));
    const pinRoutedLocalSource = vi.fn(async () => undefined);
    const markModelGroupSessionTaskEffort = vi.fn();
    const h = botTaskDispatchHarness({ 'parent-1': parentRow, 'child-mg': childRow }, {}, {
      getDbClient: () => ({ drizzle: { select: () => dbChain, update: () => ({ set: () => ({ where: async () => undefined }) }) } }),
      activeModelGroupBinding: vi.fn(async () => ({
        selection: { type: 'route' as const, id: 'frontline' },
        taskEffort: true, taskEffortLevel: 'low',
        pickedKey: 'codex\u0000openai\u0000gpt-6',
        at: 1,
      })),
      maker: {
        getSession: () => undefined,
        getSessionMeta: async () => ({
          id: 'parent-1', agentKind: 'claude-code', model: 'claude-opus-fixture',
          workDir: '/tmp/fixture/parent-1', workspaceKind: 'project',
        }),
        getCapabilities: () => ({ availableModels: [{ id: 'gpt-6', efforts: ['medium', 'high'] }] }),
      },
      readClaudeApiKey: () => 'fixture-key',
      getProviderRoutingContext: async () => ({
        availability: { codex: [{ id: 'openai', name: 'OpenAI', models: ['gpt-6'], fastModels: [] }] },
        resolveDefaultProviderIdForModel: () => 'openai',
      }),
      worktreeManager: {}, resolveFreshSourceBranch: vi.fn(), prepareHandoffWorktree,
      modelGroupSessionStart: { prepare, attach: vi.fn(), dispatched: vi.fn() },
      isModelGroupAutoSwitchEnabledForSelection: async () => false,
      pinRoutedLocalSource,
      markModelGroupSessionTaskEffort,
      openSession: async (_input: unknown, create: (row: object, guard: () => Promise<void>) => Promise<unknown>) =>
        ({ row: childRow, value: await create(childRow, async () => {}) }),
      broadcastSessionCreated: vi.fn(),
      refineCreatedTaskTitle: vi.fn(),
      persistUserTurnMessage: vi.fn(async () => undefined),
      notifyAgentIslandUserPrompt: vi.fn(),
      dispatchAgentIslandUserPrompt: vi.fn(),
      commitAgentIslandUserPrompt: vi.fn(),
      rollbackAgentIslandUserPrompt: vi.fn(),
      assertDesktopSendDispatched,
    });

    const unsupportedEffort = await h.sendToSessionInternal({
      dispatcherSessionId: 'parent-1', message: 'Delegate work', useWorktree: true,
      execution: { effort: 'max' },
    });
    expect(unsupportedEffort).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS', message: expect.stringContaining('effort') });
    const unsupportedFast = await h.sendToSessionInternal({
      dispatcherSessionId: 'parent-1', message: 'Delegate work', useWorktree: true,
      modelGroup: 'frontline', execution: { fastMode: true },
    });
    expect(unsupportedFast).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS', message: expect.stringContaining('fast mode') });
    expect(prepareHandoffWorktree).not.toHaveBeenCalled();
    expect(h.bootstrapped).toHaveLength(0);
    expect(pinRoutedLocalSource).not.toHaveBeenCalled();

    const inherited = await h.sendToSessionInternal({
      dispatcherSessionId: 'parent-1',
      message: 'Delegate work',
      execution: { effort: 'high' },
    });
    expect(inherited).toMatchObject({
      ok: true,
      targetSessionId: 'child-mg',
      wakeKind: 'created',
      modelGroup: 'frontline',
      providerId: 'openai',
    });
    expect(prepare).toHaveBeenLastCalledWith('frontline', { keptModelName: 'claude-opus-fixture' });
    expect(h.bootstrapped[0]).toMatchObject({ effort: 'high' });
    expect(pinRoutedLocalSource).toHaveBeenCalledWith('child-mg', 'openai', 'second');
    expect(h.bootstrapped[0]).toMatchObject({ id: 'child-mg', modelGroupStart: 'mg-start-token' });
    expect(markModelGroupSessionTaskEffort).toHaveBeenCalledWith('child-mg', 'high');

    const unavailable = await h.sendToSessionInternal({
      dispatcherSessionId: 'parent-1',
      message: 'Delegate work',
      modelGroup: 'empty-group',
    });
    expect(unavailable).toMatchObject({ ok: false, errorCode: 'PROVIDER_ROUTE_UNAVAILABLE' });

    const conflict = await h.sendToSessionInternal({
      dispatcherSessionId: 'parent-1',
      message: 'Delegate work',
      modelGroup: 'frontline',
      execution: { model: 'gpt-6' },
    });
    expect(conflict).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
  });
});

it('captures scheduler permissions before enqueue and uses the replacement only for recovered acceptance', async () => {
  const createOpts = { permissionMode: 'auto', planMode: false };
  const onQueuedPermissions = vi.fn();
  const onAccepted = vi.fn();
  const register = vi.fn();
  const h = botTaskDispatchHarness({ child: { permissionMode: 'auto', planModeEnabled: false } }, {}, {
    buildSessionControlInputItem: async () => ({ createOpts }),
    inputCoordinator: { ensureQueueRestored: async () => {}, enqueue: () => {
      expect(onQueuedPermissions).toHaveBeenCalledExactlyOnceWith({ permissionMode: 'auto', planMode: false });
      Object.assign(createOpts, { permissionMode: 'ask', planMode: true });
    } },
    orcaInterAgentDispatcher: { registerQueuedOrcaInterAgentAcceptedCallback: register },
  });
  await h.enqueueGroupMessage({ targetSessionId: 'child', clientId: 'scheduled', onQueuedPermissions, onAccepted });
  const accept = register.mock.calls[0][1];
  await accept(createOpts);
  expect(onAccepted).toHaveBeenLastCalledWith({ permissionMode: 'auto', planMode: false });
  await accept({ ...createOpts, recovered: true });
  expect(onAccepted).toHaveBeenLastCalledWith({ permissionMode: 'ask', planMode: true, recovered: true });
});

describe('group dispatch cancellation during preparation', () => {
  it.each([false, true])('never enqueues a stopped execution (attachments=%s)', async attachments => {
    let release!: () => void, started!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const preparing = new Promise<void>(resolve => { started = resolve; });
    const enqueue = vi.fn();
    let current = true;
    const h = botTaskDispatchHarness({ child: { permissionMode: 'ask', planModeEnabled: false } }, {}, {
      path,
      inputCoordinator: { shouldQueueNewTurn: () => false, ensureQueueRestored: async () => {}, enqueue },
      buildSessionControlInputItem: async (input: Record<string, unknown>) => {
        started(); await gate; return { ...input, createOpts: {} };
      },
      orcaInterAgentDispatcher: { registerQueuedOrcaInterAgentAcceptedCallback: vi.fn() },
    });
    h.scope.enqueueSendToSessionMessage = h.enqueueGroupMessage;
    const dispatch = h.groupDispatch({ targetSessionId: 'child', clientId: 'bot-group:stopped',
      message: 'Cancelled group request', persistedContent: 'Cancelled group request',
      assertDispatchCurrent: () => { if (!current) throw new Error('STALE_EXECUTOR'); },
      onAccepted: vi.fn(),
      ...(attachments ? { attachments: [{ id: 'file', name: 'note.txt', path: '/fixture/note.txt', category: 'document', size: 1 }] } : {}),
    }).catch(error => ({ ok: false, message: String(error) }));
    await preparing;
    current = false; release();
    expect(await dispatch).toMatchObject({ ok: false });
    expect(enqueue).not.toHaveBeenCalled();
    expect(h.sentTo).toEqual([]);
  });
});

function dispatchColdLeadInput(h: ReturnType<typeof botTaskDispatchHarness>) {
  const unexpectedQueue = () => { throw new Error('Expected the cold non-queued Orca fallback'); };
  const dispatcher = createOrcaInterAgentDispatcher({
    planOrcaRosterNote: async () => null,
    createId: () => 'orca-cold-input',
    getSessionMeta: async () => ({ agentKind: 'claude-code', workDir: '/fixture', model: 'fixture-model' }),
    getSessionRowSnapshot: async () => ({ title: 'child', status: 'active', userSendAt: null }),
    getLiveSession: () => undefined,
    shouldQueueNewTurn: () => false,
    hasSendToSessionLock: () => false,
    buildCreateOptsForQueuedSession: async () => unexpectedQueue(),
    enqueueQueuedMessage: unexpectedQueue,
    reserveNextQueuedMessage: async () => unexpectedQueue(),
    sendToSessionInternal: params => h.sendToSessionInternal({ ...params }),
    createDbMessage: async () => undefined,
    beginDirectTurnChangeSet: async () => undefined,
    abortDirectTurnChangeSet: () => undefined,
    resolveWorkerSenderLabel: async (_id, fallback) => fallback,
    isSessionRunningError: () => false,
    log: { info() {}, warn() {} },
  });
  return dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
    targetSessionId: 'child', rawContent: 'Continue', source: 'lead', senderLabel: 'Lead',
    meta: { source: 'permission-regression', context: 'cold lead dispatch' },
  });
}

describe.each(['ordinary task', 'Orca lead fallback', 'input handoff continuation'] as const)(
  '%s cold resume respects the recipient permission', entry => {
    it.each(['ask', 'auto', 'bypassPermissions'])(
      'preserves stored %s without a restore-policy flag', async permissionMode => {
        const row = { permissionMode, planModeEnabled: true };
        const h = botTaskDispatchHarness({ child: row }, {}, {
          captureSessionAgentRequest: async (_id: string, message: string) => ({ message }),
        });
        if (entry === 'ordinary task') {
          expect(await h.sendToSession({ targetSessionId: 'child', message: 'Continue', dispatcherSessionId: 'source' }))
            .toMatchObject({ ok: true, wakeKind: 'resumed' });
        } else if (entry === 'input handoff continuation') {
          await h.inputHandoffContinuation('child', 'request', 'Input completed', chatTurnRoute('child'));
        } else {
          expect(await dispatchColdLeadInput(h)).toMatchObject({ ok: true, mode: 'dispatched' });
        }
        expect(h.bootstrapped).toEqual([expect.objectContaining({ id: 'child', permissionMode })]);
        expect(h.bootstrapped[0]).not.toHaveProperty('planMode');
        expect(h.sentTo).toEqual([{ sessionId: 'child', planMode: false }]);
        expect(h.turnSources).toEqual([
          { sessionId: 'child', source: entry === 'input handoff continuation' ? 'provider-wake' : undefined },
        ]);
        expect(row).toEqual({ permissionMode, planModeEnabled: true });
      },
    );
  },
);

it('acknowledges the replaced interruption once an Orca dispatch resumes the Worker', async () => {
  const h = botTaskDispatchHarness({ child: { permissionMode: 'ask', planModeEnabled: false } });
  const bootstrap = h.scope.bootstrapSession as (opts: Record<string, unknown>) => Promise<{ session: Session }>;
  let dispatchedAt = 0;
  h.scope.bootstrapSession = async (opts: Record<string, unknown>) => {
    const created = await bootstrap(opts);
    const send = created.session.send.bind(created.session);
    created.session.send = (message, sendOpts) => send(message, { ...sendOpts, onDispatching: () => {
      dispatchedAt = Date.now();
      sendOpts?.onDispatching?.();
    } });
    return created;
  };

  expect(await dispatchColdLeadInput(h)).toMatchObject({ ok: true, mode: 'dispatched' });

  expect(h.ackSessionTurnEndedDurable).toHaveBeenCalledExactlyOnceWith('child', expect.any(Number));
  const [[, ackedAt]] = h.ackSessionTurnEndedDurable.mock.calls;
  expect(dispatchedAt).toBeGreaterThan(0);
  expect(ackedAt).toBeLessThan(dispatchedAt);
});

function chatTurnRoute(sessionId: string) {
  const session = { id: sessionId, getCurrentTurnOrigin: () => ({ kind: 'user', surface: 'im' }) };
  createChannelTurnObserver(session as unknown as Session).onDispatching();
  return captureHostWakeRoute(sessionId);
}

it('enqueues an input handoff continuation inside its route, and no other input', async () => {
  const enqueued: Array<[string, unknown]> = [];
  const h = botTaskDispatchHarness({ child: { permissionMode: 'ask', planModeEnabled: false } }, {}, {
    inputCoordinator: { ensureQueueRestored: async () => {}, shouldQueueNewTurn: () => true,
      enqueue: (sessionId: string, item: AgentInputQueuedMessage) => {
        enqueued.push([item.clientId, hostWakeRouteFor(sessionId, item.clientId)]);
      } },
    buildSessionControlInputItem: async (input: object) => ({ ...input, createOpts: {} }),
    orcaInterAgentDispatcher: { registerQueuedOrcaInterAgentAcceptedCallback: vi.fn() },
    captureSessionAgentRequest: async (_id: string, message: string) => ({ message }),
  });
  h.scope.enqueueSendToSessionMessage = h.enqueueGroupMessage;
  const route = chatTurnRoute('child');
  await h.inputHandoffContinuation('child', 'request', 'Input completed', route);
  expect(await h.sendToSession({ targetSessionId: 'child', message: 'typed meanwhile', dispatcherSessionId: 'source' }))
    .toMatchObject({ ok: true, wakeKind: 'queued' });
  expect(enqueued).toEqual([['input-handoff-result:request', route], [expect.any(String), undefined]]);
});

it.each(['chat', 'app'] as const)('queues the latest remote executor wake inside the route of the last %s turn', async last => {
  const enqueued: Array<[string, unknown]> = [];
  const items: AgentInputQueuedMessage[] = [];
  let message = 'Background commands A and B exited';
  let prepared!: () => void;
  let release!: () => void;
  const preparing = new Promise<void>(resolve => { prepared = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const h = botTaskDispatchHarness({ child: { permissionMode: 'ask', planModeEnabled: false } }, {}, {
    inputCoordinator: { ensureQueueRestored: async () => {}, shouldQueueNewTurn: () => true,
      enqueue: (sessionId: string, item: AgentInputQueuedMessage) => {
        enqueued.push([item.clientId, hostWakeRouteFor(sessionId, item.clientId)]);
        items.push(item);
      } },
    buildSessionControlInputItem: async (input: { message: string; persistedContent: string }) => {
      prepared();
      await blocked;
      return { ...input, text: input.message, chatMessage: { content: input.persistedContent }, createOpts: {} };
    },
    orcaInterAgentDispatcher: { registerQueuedOrcaInterAgentAcceptedCallback: vi.fn() },
    runTaskActionRequest: (run: () => Promise<unknown>) => run(),
  });
  h.scope.enqueueSendToSessionMessage = h.enqueueGroupMessage;
  const lastTurn = { id: 'child', getCurrentTurnOrigin: () => (last === 'chat' ? { kind: 'user', surface: 'im' } : undefined) };
  createChannelTurnObserver(lastTurn as unknown as Session).onDispatching();
  const sending = h.remoteExecWake({ sessionId: 'child', clientId: 'remote-exec-wake:1',
    get message() { return message; }, assertDispatchCurrent: () => undefined });
  await preparing;
  message = 'Background command B exited';
  release();
  expect(await sending).toMatchObject({ ok: true });
  const content = `${UI_ACTION_TRIGGER_PREFIX}${message}`;
  expect(items[0]).toMatchObject({ text: content, persistedContent: content, chatMessage: { content } });
  expect(enqueued).toEqual([['remote-exec-wake:1', last === 'chat' ? captureHostWakeRoute('child') : undefined]]);
});

it.each(['chat', 'local', 'retired at acceptance'] as const)('dispatches and records recovery for a direct input handoff (%s)', async (destination) => {
  const runtime = { id: 'child', agentKind: 'codex', getTurnGeneration: () => 1, isTurnRunning: () => false,
    getStatus: () => 'active', stablePermissionModeState: { mode: 'ask' }, stablePlanModeState: { enabled: false } };
  const recoveries: unknown[] = [];
  const h = botTaskDispatchHarness({ child: { permissionMode: 'ask', planModeEnabled: false } }, { child: runtime }, {
    inputCoordinator: { ensureQueueRestored: async () => {}, shouldQueueNewTurn: () => false,
      getInputAbortSignal: () => new AbortController().signal,
      rememberDirectSessionInput: (_runtime: object, _generation: number, item: AgentInputQueuedMessage) => {
        recoveries.push(hostWakeRouteOf(item));
        return () => undefined;
      } },
    buildSessionControlInputItem: async (input: object) => ({ ...input, createOpts: {} }),
    captureSessionAgentRequest: async (_id: string, message: string) => ({ message }),
    beginTurnChangeSetAtDispatch: async () => {
      if (destination === 'retired at acceptance') noteAppSteer('child');
    },
  });
  const route = destination === 'local' ? undefined : chatTurnRoute('child');
  await h.inputHandoffContinuation('child', 'request', 'Input completed', route);
  expect(h.sentTo).toEqual([{ sessionId: 'child', planMode: false }]);
  expect(recoveries).toEqual([route]);
  const source = destination === 'chat' ? 'provider-wake'
    : destination === 'retired at acceptance' ? 'provider-wake-local' : undefined;
  expect(h.turnSources).toEqual([{ sessionId: 'child', source }]);
});

describe('stored-mode Host dispatch keeps the persisted permission and Plan', () => {
  it.each([true, false])('uses the recovered source for lazy bootstrap (stored permission=%s)', async storedMode => {
    const row = { permissionMode: 'ask', planModeEnabled: false, providerId: 'openai-old' };
    const readRecovered = vi.fn(async () => ({ ...row, status: 'active', title: 'child', userSendAt: null, sdkSessionId: null }));
    const h = botTaskDispatchHarness({ child: row }, {}, {
      prepareUnhealthySessionForSend: vi.fn(async () => { row.providerId = 'openai'; return true; }),
      getSessionRowSnapshotStrict: readRecovered,
    });
    const result = await h.sendToSessionInternal({ targetSessionId: 'child', message: 'Continue',
      clientId: 'recovered-source', resumeWithStoredPermissionMode: storedMode });
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
    expect(h.bootstrapped).toEqual([expect.objectContaining({ providerId: 'openai',
      resumeSessionId: undefined, permissionMode: 'ask' })]);
    expect(readRecovered).toHaveBeenCalledOnce();
  });

  it.each([
    ['auto', false, 'auto'],
    ['ask', false, 'ask'],
    ['bypassPermissions', false, 'bypassPermissions'],
    ['auto', true, 'auto'],
    [null, false, 'ask'],
    ['invalid-mode', false, 'ask'],
  ] as const)(
    'starts a %s task (Plan %s) with that mode instead of Full access',
    async (permissionMode, planModeEnabled, expectedMode) => {
      const h = botTaskDispatchHarness({ child: { permissionMode, planModeEnabled } });
      const onAccepted = vi.fn(async () => undefined);
      const result = await h.delegationDispatch({
        targetSessionId: 'child',
        message: 'Fixture delegated objective',
        clientId: 'bot-delegation-start:fixture',
        onAccepted,
      });
      expect(result).toMatchObject({ ok: true, wakeKind: 'resumed' });
      expect(h.bootstrapped).toHaveLength(1);
      expect(h.bootstrapped[0]).toMatchObject({
        id: 'child',
        permissionMode: expectedMode,
        planMode: planModeEnabled,
      });
      expect(h.sentTo).toEqual([{ sessionId: 'child', planMode: false }]);
      expect(onAccepted).toHaveBeenCalledOnce();
    },
  );

  it('cold-starts the requesting task with its own persisted mode when the result is delivered', async () => {
    const h = botTaskDispatchHarness({ requester: { permissionMode: 'ask', planModeEnabled: false } });
    await h.delegationDispatch({
      targetSessionId: 'requester',
      message: 'Fixture completion notice',
      persistedContent: '[UI_ACTION_TRIGGER]Fixture completion notice',
      clientId: 'bot-delegation-completion:fixture:1',
    });
    expect(h.bootstrapped).toEqual([
      expect.objectContaining({ id: 'requester', permissionMode: 'ask', planMode: false }),
    ]);
  });

  it('sends to an already running task without rebuilding it or touching its permission', async () => {
    const setPermissionMode = vi.fn();
    const setPlanMode = vi.fn();
    const live = {
      id: 'child',
      agentKind: 'claude-code',
      remoteHostId: null,
      isTurnRunning: () => false,
      getStatus: () => 'active',
      setPermissionMode,
      setPlanMode,
    };
    const h = botTaskDispatchHarness(
      { child: { permissionMode: 'auto', planModeEnabled: false } },
      { child: live },
    );
    const result = await h.delegationDispatch({
      targetSessionId: 'child',
      message: 'Fixture interjection',
      clientId: 'bot-delegation-interject:fixture',
    });
    expect(result).toMatchObject({ ok: true, wakeKind: 'already-active' });
    expect(h.bootstrapped).toHaveLength(0);
    expect(h.sentTo).toEqual([{ sessionId: 'child', planMode: false }]);
    expect(setPermissionMode).not.toHaveBeenCalled();
    expect(setPlanMode).not.toHaveBeenCalled();
  });
});

describe('cold start of a plugin engine task', () => {
  it('keeps the plugin engine instead of reading the row as Claude', async () => {
    const reconcile = createSessionOptionsReconciler({ log: { warn() {} }, readSession: async () => ({
      agentKind: 'acp', model: 'deepseek-v4-pro', sdkSessionId: null, providerId: 'acp-plugin:dsh-acp:dsh',
      fastMode: false, permissionMode: 'ask', planModeEnabled: false,
    }) });
    const co = { agentKind: 'acp', workingDir: '/repo', model: 'deepseek-v4-pro', providerId: 'acp-plugin:dsh-acp:dsh' };
    await reconcile('task-1', co as unknown as MakerSessionCreateOpts);
    expect(co).toMatchObject({ agentKind: 'acp', providerId: 'acp-plugin:dsh-acp:dsh', model: 'deepseek-v4-pro' });
  });
});

describe('queued cold start keeps the persisted Plan', () => {
  function reconcileWithRow(row: SessionExecutionRow) {
    const reconcile = createSessionOptionsReconciler({ log: { warn() {} }, readSession: async () => row });
    return (id: string, co: Record<string, unknown>) => reconcile(id, co as MakerSessionCreateOpts);
  }

  it.each([true, false])('starts a queued Host input with the stored Plan %s', async (planModeEnabled) => {
    const reconcile = reconcileWithRow({
      agentKind: 'cc',
      model: 'claude-opus-fixture',
      sdkSessionId: 'sdk-child',
      providerId: 'fixture-provider',
      effort: 'high',
      fastMode: false,
      permissionMode: 'auto',
      planModeEnabled,
      agentDeviceId: null,
      remoteHostId: null,
    });
    const co: Record<string, unknown> = {
      agentKind: 'claude-code',
      permissionMode: 'bypassPermissions',
      planMode: false,
    };
    await reconcile('child', co);
    expect(co).toMatchObject({ permissionMode: 'auto', planMode: planModeEnabled });
  });
});

describe('pre-send account history wiring', () => {
  const start = registerSource.indexOf('const resolveCodexHistoryHome =');
  const end = registerSource.indexOf('let runtimePluginBudgetClearer:', start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  const body = ts.transpileModule(registerSource.slice(start, end).replaceAll('export ', ''), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;

  for (const engine of ['codex', 'acp']) {
    it.each(['initial', 'retry', 'failed retry'])('forwards the ' + engine + ' recovery context and cancels the usage wait only after handoff (%s)', async mode => {
      const id = engine + '-task';
      const retry = mode === 'initial' ? undefined : { userClientId: 'retry-1', onHandoff: vi.fn() };
      const signal = new AbortController().signal;
      const assertCurrent = vi.fn();
      const invokeRemote = vi.fn();
      const history = vi.fn(async () => ({ historyHome: 'original-home' }));
      const order: string[] = [];
      const prepareNativeSessionRecovery = vi.fn(async (_id: string, _mode: string, check: () => void) => {
        check();
        await Promise.resolve();
        if (mode === 'failed retry') throw new Error('handoff failed');
        order.push('durable-handoff');
      });
      const cancelUsageLimitWait = vi.fn(() => { order.push('cancel-wait'); });
      type Recovery = { invokeRemote: unknown; rebuild(id: string, check: () => void): Promise<void> };
      const pluginPrepare = vi.fn(async (sessionId: string, deps: Recovery) => {
        expect(deps.invokeRemote).toBe(invokeRemote);
        if (engine !== 'acp') return false;
        await deps.rebuild(sessionId, assertCurrent);
        return true;
      });
      const prepare = vi.fn(async (sessionId: string, deps: Recovery & {
        resolveCodexHistoryHome(thread: string): Promise<string | undefined>;
      }) => {
        expect(deps.invokeRemote).toBe(invokeRemote);
        expect(await deps.resolveCodexHistoryHome('legacy-thread')).toBe('original-home');
        await deps.rebuild(sessionId, assertCurrent);
        return true;
      });
      const failover = vi.fn();
      const ports = {
        withRemoteAccountReads, remoteBackgroundInvoke: invokeRemote, readSubscriptionRuntimeSession: vi.fn(),
        readCodexThreadStorageReadOnly: history, preparePluginEngineAccountForSend: pluginPrepare,
        prepareSubscriptionAccountForSend: prepare, prepareSubscriptionAccountFailover: failover,
        agentInputCoordinatorHolder: { cancelUsageLimitWait, getInputAbortSignal: () => signal },
        contextOverflowRolloverHolder: { prepareNativeSessionRecovery },
      };
      const run = new Function(...Object.keys(ports), `${body}; return prepareUnhealthySessionForSend;`)(...Object.values(ports));
      if (mode === 'failed retry') {
        await expect(run(id, retry)).rejects.toThrow('handoff failed');
        expect(cancelUsageLimitWait).not.toHaveBeenCalled();
      } else {
        expect(await run(id, retry)).toBe(true);
        expect(cancelUsageLimitWait).toHaveBeenCalledExactlyOnceWith(id);
        expect(order).toEqual(['durable-handoff', 'cancel-wait']);
      }
      expect(pluginPrepare).toHaveBeenCalledOnce();
      expect(prepare).toHaveBeenCalledTimes(Number(engine === 'codex'));
      if (engine === 'codex') expect(history).toHaveBeenCalledExactlyOnceWith('legacy-thread');
      else expect(history).not.toHaveBeenCalled();
      expect(prepareNativeSessionRecovery).toHaveBeenCalledExactlyOnceWith(id, 'retain-route', assertCurrent, signal, retry);
      expect(assertCurrent).toHaveBeenCalledOnce();
      expect(failover).not.toHaveBeenCalled();
    });
  }
});

describe('sendToSessionInternal create non-escalating permission inheritance', () => {
  it.each(['ask', 'auto', 'plan', 'bypassPermissions'] as const)(
    'inherits dispatcher permissionMode=%s without silently escalating to bypassPermissions',
    async (sourceMode) => {
      const openSessionCalls: Array<Record<string, unknown>> = [];
      const dbChain = {
        from: () => dbChain,
        innerJoin: () => dbChain,
        where: () => dbChain,
        limit: async () => [{ id: 'source', title: 'Source', permissionMode: sourceMode, effort: 'medium', fastMode: false, providerId: 'anthropic' }],
      };
      const h = botTaskDispatchHarness({}, {}, {
        getDbClient: () => ({ drizzle: { select: () => dbChain } }),
        openSession: async (input: { body: Record<string, unknown> }, run: (row: Record<string, unknown>, assertCurrent: () => void) => Promise<unknown>) => {
          openSessionCalls.push(input.body);
          const row = { id: 'created-task', ...input.body };
          const value = await run(row, () => {});
          return { row, value };
        },
        broadcastSessionCreated: () => {},
        readClaudeApiKey: () => 'fixture-key',
        getProviderRoutingContext: async () => ({
          availability: { 'claude-code': [{ id: 'anthropic', name: 'Anthropic', models: ['claude-opus-fixture'] }], codex: [], pi: [] },
          resolveDefaultProviderIdForModel: () => 'anthropic',
        }),
        maker: {
          getSession: () => undefined,
          getSessionMeta: async () => ({
            id: 'source',
            agentKind: 'claude-code',
            workDir: '/tmp/fixture/source',
            projectDir: null,
            workspaceKind: 'dialogue',
            model: 'claude-opus-fixture',
            remoteHostId: null,
          }),
          getCapabilities: () => ({ availableModels: [{ id: 'claude-opus-fixture' }] }),
        },
      });
      const res = await h.sendToSessionInternal({
        dispatcherSessionId: 'source',
        message: 'Follow PR #122 in an independent task',
        title: '#122 Fix deadlock',
      });
      expect(res).toMatchObject({ ok: true, wakeKind: 'created' });
      expect(openSessionCalls).toHaveLength(1);
      expect(openSessionCalls[0]?.permissionMode).toBe(sourceMode);
      expect(h.bootstrapped[0]?.permissionMode).toBe(sourceMode);
    },
  );

  it('attaches initiatorSessionId to a newly created live session before first dispatch and keeps it for follow-up sends', async () => {
    const wireMessages: string[] = [];
    const liveSessions: Record<string, Record<string, unknown>> = {};
    const dbChain = {
      from: () => dbChain,
      innerJoin: () => dbChain,
      where: () => dbChain,
      limit: async () => [{ id: 'source', title: 'Source', permissionMode: 'auto', effort: 'medium', fastMode: false, providerId: 'anthropic' }],
    };
    const updateChain = {
      set: () => updateChain,
      where: async () => undefined,
    };
    const h = botTaskDispatchHarness(
      { 'created-task': { permissionMode: 'auto', planModeEnabled: false } },
      liveSessions,
      {
        getDbClient: () => ({ drizzle: { select: () => dbChain, update: () => updateChain } }),
        buildWireMessageSourceNote,
        shouldPrependMobileClientPromptNote,
        prependNoteToWireUserMessage,
        readSenderIdentity: async (sessionId: string) => ({ title: sessionId === 'source' ? 'Initiator' : 'Other' }),
        sessionQueueOriginForDispatcher,
        openSession: async (input: { body: Record<string, unknown> }, run: (row: Record<string, unknown>, assertCurrent: () => void) => Promise<unknown>) => {
          const row = { id: 'created-task', ...input.body };
          const value = await run(row, () => {});
          return { row, value };
        },
        bootstrapSession: async () => {
          const session = {
            id: 'created-task',
            agentKind: 'claude-code',
            isTurnRunning: () => false,
            getStatus: () => 'active',
            hasRecyclableProjectResourceDrift: () => false,
            getCurrentTurnOrigin: () => undefined,
            sendToSessionHint: { agentKind: 'claude-code' as const, supportsRemote: true },
            send: async (message: unknown, opts: SessionSendOptions) => {
              wireMessages.push(typeof message === 'string' ? message : JSON.stringify(message));
              await opts.onAccepted?.(new AbortController().signal);
              opts.onDispatching?.();
              return { accepted: true };
            },
          };
          liveSessions['created-task'] = session;
          return { session };
        },
        broadcastSessionCreated: () => {},
        readClaudeApiKey: () => 'fixture-key',
        getProviderRoutingContext: async () => ({
          availability: { 'claude-code': [{ id: 'anthropic', name: 'Anthropic', models: ['claude-opus-fixture'] }], codex: [], pi: [] },
          resolveDefaultProviderIdForModel: () => 'anthropic',
        }),
        maker: {
          getSession: (id: string) => liveSessions[id],
          getSessionMeta: async (id: string) => ({
            id,
            agentKind: 'claude-code',
            workDir: `/tmp/fixture/${id}`,
            projectDir: null,
            workspaceKind: 'dialogue',
            model: 'claude-opus-fixture',
            remoteHostId: null,
          }),
          getCapabilities: () => ({ availableModels: [{ id: 'claude-opus-fixture' }] }),
        },
      },
    );

    const created = await h.sendToSessionInternal({
      dispatcherSessionId: 'source',
      message: 'Investigate flaky CI',
      title: 'CI Check',
    });
    expect(created).toMatchObject({ ok: true, wakeKind: 'created', targetSessionId: 'created-task' });
    expect(liveSessions['created-task']?.sendToSessionHint).toMatchObject({ initiatorSessionId: 'source' });
    expect(wireMessages[0]).toContain('发起方能在派出任务一览里看到你的状态，进度不用发回。');

    const followUp = await h.sendToSessionInternal({
      dispatcherSessionId: 'source',
      targetSessionId: 'created-task',
      message: 'Also check Windows logs',
    });
    expect(followUp).toMatchObject({ ok: true });
    expect(wireMessages[1]).toContain('发起方能在派出任务一览里看到你的状态，进度不用发回。');

    const thirdParty = await h.sendToSessionInternal({
      dispatcherSessionId: 'other-task',
      targetSessionId: 'created-task',
      message: 'FYI from sibling task',
    });
    expect(thirdParty).toMatchObject({ ok: true });
    expect(wireMessages[2]).not.toContain('发起方能在派出任务一览里看到你的状态，进度不用发回。');
  });

  it('wraps ACP readSendToSessionHint with initiatorSessionId for local initiators and excludes bot initiators', async () => {
    const runScenario = async (opts: {
      dispatcherSessionId: string;
      botId?: string;
      helperInitiallyEnabled: boolean;
    }) => {
      const wireMessages: string[] = [];
      let helperEnabled = opts.helperInitiallyEnabled;
      const liveSessions: Record<string, Record<string, unknown>> = {};
      let selectCalls = 0;
      const dbChain = {
        from: () => dbChain,
        innerJoin: () => dbChain,
        where: () => dbChain,
        limit: async () => {
          selectCalls += 1;
          if (selectCalls === 1) {
            return [{
              id: opts.dispatcherSessionId,
              title: 'Source',
              permissionMode: 'auto',
              effort: 'medium',
              fastMode: false,
              providerId: 'anthropic',
            }];
          }
          return opts.botId ? [{ botId: opts.botId, botName: 'Buddy' }] : [];
        },
      };
      const updateChain = { set: () => updateChain, where: async () => undefined };
      const h = botTaskDispatchHarness(
        { 'created-acp': { permissionMode: 'auto', planModeEnabled: false } },
        liveSessions,
        {
          getDbClient: () => ({ drizzle: { select: () => dbChain, update: () => updateChain } }),
          buildWireMessageSourceNote,
          shouldPrependMobileClientPromptNote,
          prependNoteToWireUserMessage,
          readSenderIdentity: async () => ({ title: 'Initiator' }),
          sessionQueueOriginForDispatcher,
          openSession: async (input: { body: Record<string, unknown> }, run: (row: Record<string, unknown>, assertCurrent: () => void) => Promise<unknown>) => {
            const row = { id: 'created-acp', ...input.body };
            const value = await run(row, () => {});
            return { row, value };
          },
          bootstrapSession: async () => {
            const session = {
              id: 'created-acp',
              agentKind: 'acp',
              isTurnRunning: () => false,
              getStatus: () => 'active',
              hasRecyclableProjectResourceDrift: () => false,
              getCurrentTurnOrigin: () => undefined,
              sendToSessionHint: helperEnabled ? { agentKind: 'acp' as const, supportsRemote: false } : undefined,
              readSendToSessionHint: async () => (helperEnabled ? { agentKind: 'acp' as const, supportsRemote: false } : undefined),
              send: async (message: unknown, sendOpts: SessionSendOptions) => {
                wireMessages.push(typeof message === 'string' ? message : JSON.stringify(message));
                await sendOpts.onAccepted?.(new AbortController().signal);
                sendOpts.onDispatching?.();
                return { accepted: true };
              },
            };
            liveSessions['created-acp'] = session;
            return { session };
          },
          broadcastSessionCreated: () => {},
          readClaudeApiKey: () => 'fixture-key',
          getProviderRoutingContext: async () => ({
            availability: { 'claude-code': [{ id: 'anthropic', name: 'Anthropic', models: ['claude-opus-fixture'] }], codex: [], pi: [] },
            resolveDefaultProviderIdForModel: () => 'anthropic',
          }),
          maker: {
            getSession: (id: string) => liveSessions[id],
            getSessionMeta: async (id: string) => ({
              id,
              agentKind: 'claude-code',
              workDir: `/tmp/fixture/${id}`,
              projectDir: null,
              workspaceKind: 'dialogue',
              model: 'claude-opus-fixture',
              remoteHostId: null,
            }),
            getCapabilities: () => ({ availableModels: [{ id: 'claude-opus-fixture' }] }),
          },
        },
      );

      const created = await h.sendToSessionInternal({
        dispatcherSessionId: opts.dispatcherSessionId,
        message: 'Check ACP task',
        title: 'ACP Check',
      });
      expect(created).toMatchObject({ ok: true, wakeKind: 'created', targetSessionId: 'created-acp' });
      return {
        live: liveSessions['created-acp'] as {
          sendToSessionInitiatorId?: string;
          sendToSessionHint?: Record<string, unknown>;
          readSendToSessionHint?: () => Promise<Record<string, unknown> | undefined>;
        },
        wireMessages,
        setHelperEnabled: (value: boolean) => { helperEnabled = value; },
        sendFollowUp: () => h.sendToSessionInternal({
          dispatcherSessionId: opts.dispatcherSessionId,
          targetSessionId: 'created-acp',
          message: 'Follow up',
        }),
      };
    };

    const localInitiallyOff = await runScenario({ dispatcherSessionId: 'source', helperInitiallyEnabled: false });
    expect(localInitiallyOff.live.sendToSessionInitiatorId).toBe('source');
    expect(await localInitiallyOff.live.readSendToSessionHint?.()).toBeUndefined();
    expect(localInitiallyOff.wireMessages[0]).not.toContain('发起方能在派出任务一览里看到你的状态，进度不用发回。');

    localInitiallyOff.setHelperEnabled(true);
    expect(await localInitiallyOff.live.readSendToSessionHint?.()).toEqual({
      agentKind: 'acp',
      supportsRemote: false,
      initiatorSessionId: 'source',
    });
    await localInitiallyOff.sendFollowUp();
    expect(localInitiallyOff.wireMessages[1]).toContain('发起方能在派出任务一览里看到你的状态，进度不用发回。');

    localInitiallyOff.setHelperEnabled(false);
    expect(await localInitiallyOff.live.readSendToSessionHint?.()).toBeUndefined();

    const botInit = await runScenario({ dispatcherSessionId: 'source', botId: 'bot-1', helperInitiallyEnabled: true });
    expect(botInit.live.sendToSessionInitiatorId).toBeUndefined();
    expect(await botInit.live.readSendToSessionHint?.()).toEqual({ agentKind: 'acp', supportsRemote: false });
  });
});

describe('sendToSessionInternal two-phase worktree provisioning wiring', () => {
  it('handles preflight rejection, fast-path rollback, fast-path ready, async provisioning, and blocked follow-up sends', async () => {
    const dbRows = new Map<string, Record<string, unknown>>();
    const deletedRows: string[] = [];
    const broadcasted: string[] = [];
    const enqueue = vi.fn(async () => undefined);
    let uuidSeq = 0;

    const makeHarness = (overrides: Record<string, unknown>) =>
      botTaskDispatchHarness(
        {},
        {},
        {
          randomUUID: () => `prov-sess-${++uuidSeq}`,
          openSession: vi.fn(async (input: { id?: string; body: Record<string, unknown> }) => {
            const id = input.id ?? `prov-sess-${++uuidSeq}`;
            const row = { ...input.body, id, status: 'active', userSendAt: null, planModeEnabled: false };
            dbRows.set(id, row);
            return { row, value: undefined };
          }),
          deleteUnsentSessionRow: vi.fn(async (id: string) => {
            deletedRows.push(id);
            dbRows.delete(id);
          }),
          getSessionRowSnapshot: async (id: string) => dbRows.get(id) ?? null,
          maker: {
            getSession: () => undefined,
            getSessionMeta: async (id: string) => {
              const row = dbRows.get(id);
              if (row) {
                return {
                  id,
                  agentKind: row.agentKind === 'cc' ? 'claude-code' : row.agentKind,
                  workDir: row.workingDir,
                  model: row.model,
                };
              }
              return { id, agentKind: 'claude-code', workDir: '/repo', model: 'claude-opus-fixture' };
            },
          },
          broadcastSessionCreated: (id: string) => broadcasted.push(id),
          awaitAgentInputQueueSnapshotPersistence: async () => undefined,
          enqueueSendToSessionMessage: enqueue,
          worktreeManager: {
            getForSession: () => null,
            listAll: () => [],
            detectCwd: async () => ({ gitInstalled: true, isGitRepo: true, repoRoot: '/repo', isWorktree: false }),
          },
          resolveHandoffBaseRepo: vi.fn(async () => ({ baseRepo: '/repo' })),
          ...overrides,
        },
      );

    {
      const holder = { beginProvisioning: vi.fn(), cancelProvisioning: vi.fn(), enforceLockIfBlocked: vi.fn(), isBlocked: () => false };
      const h = makeHarness({
        handoffProvisioningHolder: holder,
        resolveHandoffBaseRepo: vi.fn(async () => ({ baseRepo: null, message: 'Not a git repo' })),
      });
      const res = await h.sendToSessionInternal({ dispatcherSessionId: 'source', message: 'Work', useWorktree: true });
      expect(res).toMatchObject({ ok: false, errorCode: 'WORKTREE_UNAVAILABLE', message: 'Not a git repo' });
      expect(holder.beginProvisioning).not.toHaveBeenCalled();
      expect(dbRows.size).toBe(0);
    }

    {
      const holder = {
        beginProvisioning: vi.fn(async () => ({ state: 'failed' as const, message: 'git worktree failed' })),
        cancelProvisioning: vi.fn(),
        enforceLockIfBlocked: vi.fn(),
        isBlocked: () => false,
      };
      const h = makeHarness({ handoffProvisioningHolder: holder });
      const res = await h.sendToSessionInternal({ dispatcherSessionId: 'source', message: 'Work', useWorktree: true });
      expect(res).toMatchObject({ ok: false, errorCode: 'WORKTREE_UNAVAILABLE', message: 'git worktree failed' });
      expect(deletedRows).toHaveLength(1);
      expect(dbRows.size).toBe(0);
      expect(enqueue).not.toHaveBeenCalled();
      expect(broadcasted).toEqual([]);
    }

    {
      const holder = {
        beginProvisioning: vi.fn(async ({ sessionId }: { sessionId: string }) => {
          const r = dbRows.get(sessionId);
          if (r) r.workingDir = '/repo/.cindy-worktrees/fast-wt';
          return { state: 'ready' as const, meta: { path: '/repo/.cindy-worktrees/fast-wt', baseRepo: tmpdir() } };
        }),
        cancelProvisioning: vi.fn(),
        enforceLockIfBlocked: vi.fn(),
        isBlocked: () => false,
      };
      const h = makeHarness({ handoffProvisioningHolder: holder });
      const res = await h.sendToSessionInternal({ dispatcherSessionId: 'source', message: 'Fast work', useWorktree: true });
      expect(res).toMatchObject({
        ok: true,
        wakeKind: 'created',
        worktreePath: '/repo/.cindy-worktrees/fast-wt',
        worktreeTemporaryLocation: true,
        workingDir: '/repo/.cindy-worktrees/fast-wt',
      });
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(broadcasted).toHaveLength(1);
    }

    {
      const blockedIds = new Set<string>();
      const enforceLockIfBlocked = vi.fn();
      const holder = {
        beginProvisioning: vi.fn(async ({ sessionId }: { sessionId: string }) => {
          blockedIds.add(sessionId);
          return { state: 'provisioning' as const };
        }),
        cancelProvisioning: vi.fn(),
        enforceLockIfBlocked,
        isBlocked: (id: string) => blockedIds.has(id),
      };
      const h = makeHarness({
        handoffProvisioningHolder: holder,
        resolveHandoffBaseRepo: vi.fn(async () => ({ baseRepo: tmpdir() })),
      });
      const res = await h.sendToSessionInternal({ dispatcherSessionId: 'source', message: 'Slow repo work', useWorktree: true });
      expect(res).toMatchObject({
        ok: true,
        wakeKind: 'provisioning',
        worktreeStatus: 'provisioning',
        worktreePath: null,
        worktreeTemporaryLocation: true,
      });
      const createdId = (res as { targetSessionId: string }).targetSessionId;
      expect(enqueue).toHaveBeenCalledTimes(2);

      const followUp = await h.sendToSessionInternal({ targetSessionId: createdId, message: 'Extra context' });
      expect(followUp).toMatchObject({ ok: true, wakeKind: 'queued' });
      expect(enforceLockIfBlocked).toHaveBeenCalledWith(createdId);
      expect(enqueue).toHaveBeenCalledTimes(3);
      expect(h.bootstrapped).toEqual([]);
    }
  });

  it('aborts slow prepareHandoffWorktree on caller signal without opening a session and recycles orphan worktree', async () => {
    let resolveWorktree!: (value: { ok: true; sessionId: string; meta: { path: string; baseRepo: string; sourceBranch: string } }) => void;
    let markWorktreeStarted!: () => void;
    const worktreeStarted = new Promise<void>((resolve) => {
      markWorktreeStarted = resolve;
    });
    let passedSignal: AbortSignal | undefined;
    const removeWorktreeForSession = vi.fn(async () => undefined);
    const openSession = vi.fn();
    const enqueue = vi.fn(async () => undefined);
    const broadcasted: string[] = [];

    const h = botTaskDispatchHarness(
      {},
      {},
      {
        handoffProvisioningHolder: null,
        openSession,
        enqueueSendToSessionMessage: enqueue,
        broadcastSessionCreated: (id: string) => { broadcasted.push(id); },
        maker: {
          getSession: () => undefined,
          getSessionMeta: async (id: string) => ({
            id,
            agentKind: 'claude-code',
            workDir: '/repo',
            model: 'claude-opus-fixture',
          }),
        },
        worktreeManager: {
          getForSession: () => null,
          listAll: () => [],
          detectCwd: async () => ({ gitInstalled: true, isGitRepo: true, repoRoot: '/repo', isInsideWorktree: false }),
          removeWorktreeForSession,
        },
        prepareHandoffWorktree: vi.fn((_deps, _disp, _dir, opts?: { signal?: AbortSignal }) => {
          passedSignal = opts?.signal;
          markWorktreeStarted();
          return new Promise((resolve) => {
            resolveWorktree = resolve;
          });
        }),
      },
    );

    const controller = new AbortController();
    const pending = h.sendToSessionInternal({
      dispatcherSessionId: 'source',
      message: 'Fix slow worktree race',
      useWorktree: true,
      baseRef: 'origin/main',
      signal: controller.signal,
    });

    await worktreeStarted;
    controller.abort();

    const result = await pending;
    expect(result).toMatchObject({ ok: false, errorCode: 'REQUEST_CANCELLED' });
    expect(passedSignal?.aborted).toBe(true);
    expect(openSession).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(broadcasted).toEqual([]);
    expect(h.bootstrapped).toEqual([]);

    resolveWorktree({
      ok: true,
      sessionId: 'orphan-wt-session',
      meta: { path: '/repo/.cindy-worktrees/orphan', baseRepo: '/repo', sourceBranch: 'refs/remotes/origin/main' },
    });
    await vi.waitFor(() => {
      expect(removeWorktreeForSession).toHaveBeenCalledWith('orphan-wt-session');
    });
    expect(openSession).not.toHaveBeenCalled();
    expect(broadcasted).toEqual([]);
  });

  it('routes base_ref through async handoffProvisioningHolder, guards invalid base_ref, and isolates post-handoff abort', async () => {
    const dbRows = new Map<string, Record<string, unknown>>();
    const deletedRows: string[] = [];
    const broadcasted: string[] = [];
    const enqueue = vi.fn(async () => undefined);
    const prepareHandoffWorktree = vi.fn();
    let uuidSeq = 0;

    const makeHarness = (holder: Record<string, unknown>) =>
      botTaskDispatchHarness(
        {},
        {},
        {
          randomUUID: () => `prov-base-ref-${++uuidSeq}`,
          handoffProvisioningHolder: holder,
          prepareHandoffWorktree,
          openSession: vi.fn(async (input: { id?: string; body: Record<string, unknown> }) => {
            const id = input.id ?? `prov-base-ref-${++uuidSeq}`;
            const row = { ...input.body, id, status: 'active', userSendAt: null, planModeEnabled: false };
            dbRows.set(id, row);
            return { row, value: undefined };
          }),
          deleteUnsentSessionRow: vi.fn(async (id: string) => {
            deletedRows.push(id);
            dbRows.delete(id);
          }),
          getSessionRowSnapshot: async (id: string) => dbRows.get(id) ?? null,
          maker: {
            getSession: () => undefined,
            getSessionMeta: async (id: string) => {
              const r = dbRows.get(id);
              if (r) {
                return {
                  id,
                  agentKind: r.agentKind === 'cc' ? 'claude-code' : r.agentKind,
                  workDir: r.workingDir,
                  model: r.model,
                };
              }
              return { id, agentKind: 'claude-code', workDir: '/repo', model: 'claude-opus-fixture' };
            },
          },
          broadcastSessionCreated: (id: string) => { broadcasted.push(id); },
          enqueueSendToSessionMessage: enqueue,
          awaitAgentInputQueueSnapshotPersistence: async () => undefined,
          worktreeManager: {
            getForSession: () => null,
            listAll: () => [],
            detectCwd: async () => ({ gitInstalled: true, isGitRepo: true, repoRoot: '/repo', isInsideWorktree: false }),
            removeWorktreeForSession: vi.fn(async () => undefined),
          },
          resolveHandoffBaseRepo: vi.fn(async () => ({ baseRepo: '/repo' })),
        },
      );

    {
      const cancelProvisioning = vi.fn();
      const beginProvisioning = vi.fn(async () => ({ state: 'provisioning' as const }));
      const h = makeHarness({
        beginProvisioning,
        cancelProvisioning,
        enforceLockIfBlocked: vi.fn(),
        isBlocked: () => true,
      });
      const caller = new AbortController();
      const res = await h.sendToSessionInternal({
        dispatcherSessionId: 'source',
        message: 'Slow explicit base_ref',
        sparseProfile: 'docs',
        useWorktree: true,
        baseRef: 'origin/main',
        signal: caller.signal,
      });
      expect(res).toMatchObject({
        ok: true,
        wakeKind: 'provisioning',
        worktreeStatus: 'provisioning',
        worktreeSparseProfile: 'docs',
      });
      expect(prepareHandoffWorktree).not.toHaveBeenCalled();
      expect(beginProvisioning).toHaveBeenCalledWith(expect.objectContaining({
        sourceRef: 'origin/main',
        sparseProfile: 'docs',
        callerSignal: caller.signal,
      }));
      caller.abort();
      expect(cancelProvisioning).not.toHaveBeenCalled();
    }

    {
      const beginProvisioning = vi.fn(async () => ({
        state: 'failed' as const,
        message: 'invalid ref: refs/remotes/origin/missing. The remote has no such branch.',
      }));
      const h = makeHarness({
        beginProvisioning,
        cancelProvisioning: vi.fn(),
        enforceLockIfBlocked: vi.fn(),
        isBlocked: () => false,
      });
      const res = await h.sendToSessionInternal({
        dispatcherSessionId: 'source',
        message: 'Bad base_ref',
        useWorktree: true,
        baseRef: 'origin/missing',
      });
      expect(res).toMatchObject({
        ok: false,
        errorCode: 'WORKTREE_UNAVAILABLE',
      });
      if (res.ok) throw new Error('expected failure');
      expect(res.message).toContain('origin/missing');
      expect(deletedRows).toHaveLength(1);
    }

    {
      const beginProvisioning = vi.fn(async () => ({
        state: 'failed' as const,
        cancelled: true as const,
        message: 'Worktree provisioning aborted by caller',
      }));
      const h = makeHarness({
        beginProvisioning,
        cancelProvisioning: vi.fn(),
        enforceLockIfBlocked: vi.fn(),
        isBlocked: () => false,
      });
      const caller = new AbortController();
      const res = await h.sendToSessionInternal({
        dispatcherSessionId: 'source',
        message: 'Cancelled during fast-wait',
        useWorktree: true,
        baseRef: 'origin/main',
        signal: caller.signal,
      });
      expect(res).toMatchObject({ ok: false, errorCode: 'REQUEST_CANCELLED' });
      expect(deletedRows).toHaveLength(2);
      expect(broadcasted).toHaveLength(1);
      expect(enqueue).toHaveBeenCalledTimes(1);
    }
  });

  it('removes worktree even when async provisioning aborts or fails after handoff', async () => {
    const dbRows = new Map<string, Record<string, unknown>>();
    const deletedRows: string[] = [];
    const removedWorktrees: string[] = [];
    let uuidSeq = 0;

    const runScenario = async (mode: 'abort' | 'throw') => {
      const cancelProvisioning = vi.fn();
      const removeWorktreeForSession = vi.fn(async (id: string) => {
        if (dbRows.has(id)) return;
        removedWorktrees.push(id);
      });
      const caller = new AbortController();
      const h = botTaskDispatchHarness(
        {},
        {},
        {
          randomUUID: () => `prov-race-${++uuidSeq}`,
          handoffProvisioningHolder: {
            beginProvisioning: vi.fn(async () => ({ state: 'provisioning' as const })),
            cancelProvisioning,
            enforceLockIfBlocked: vi.fn(),
            isBlocked: () => true,
          },
          openSession: vi.fn(async (input: { id?: string; body: Record<string, unknown> }) => {
            const id = input.id ?? `prov-race-${++uuidSeq}`;
            const row = { ...input.body, id, status: 'active', userSendAt: null, planModeEnabled: false };
            dbRows.set(id, row);
            return { row, value: undefined };
          }),
          deleteUnsentSessionRow: vi.fn(async (id: string) => {
            deletedRows.push(id);
            dbRows.delete(id);
          }),
          getSessionRowSnapshot: async (id: string) => {
            if (mode === 'abort') caller.abort();
            return mode === 'throw' ? null : (dbRows.get(id) ?? null);
          },
          maker: {
            getSession: () => undefined,
            getSessionMeta: async (id: string) => ({
              id,
              agentKind: 'claude-code',
              workDir: '/repo',
              model: 'claude-opus-fixture',
            }),
          },
          broadcastSessionCreated: vi.fn(),
          enqueueSendToSessionMessage: vi.fn(async () => undefined),
          worktreeManager: {
            getForSession: () => null,
            listAll: () => [],
            detectCwd: async () => ({ gitInstalled: true, isGitRepo: true, repoRoot: '/repo', isInsideWorktree: false }),
            removeWorktreeForSession,
          },
          resolveHandoffBaseRepo: vi.fn(async () => ({ baseRepo: '/repo' })),
        },
      );

      const res = await h.sendToSessionInternal({
        dispatcherSessionId: 'source',
        message: `Race scenario ${mode}`,
        useWorktree: true,
        signal: caller.signal,
      });
      return { res, cancelProvisioning, removeWorktreeForSession, id: `prov-race-${uuidSeq}` };
    };

    const aborted = await runScenario('abort');
    expect(aborted.res).toMatchObject({ ok: false, errorCode: 'REQUEST_CANCELLED' });
    expect(aborted.cancelProvisioning).toHaveBeenCalledWith(aborted.id);
    expect(aborted.removeWorktreeForSession).toHaveBeenCalledWith(
      aborted.id,
      expect.objectContaining({
        preserveDirty: true,
        assertWriteAllowed: expect.any(Function),
        canRemove: expect.any(Function),
      }),
    );
    expect(deletedRows).toContain(aborted.id);
    expect(removedWorktrees).toContain(aborted.id);

    const threw = await runScenario('throw');
    expect(threw.res).toMatchObject({ ok: false, errorCode: 'AGENT_NOT_READY' });
    expect(threw.cancelProvisioning).toHaveBeenCalledWith(threw.id);
    expect(threw.removeWorktreeForSession).toHaveBeenCalledWith(
      threw.id,
      expect.objectContaining({
        preserveDirty: true,
        assertWriteAllowed: expect.any(Function),
        canRemove: expect.any(Function),
      }),
    );
    expect(deletedRows).toContain(threw.id);
    expect(removedWorktrees).toContain(threw.id);
  });

  it.each(['abort', 'throw', 'during-rollback', 'during-remove'] as const)(
    'preserves old owner worktree when owner switches on %s after async provisioning handoff',
    async (mode) => {
      const dbRows = new Map<string, Record<string, unknown>>();
      const removedWorktrees: string[] = [];
      let currentOwner: Record<string, unknown> = { owner: 'account-A' };
      const cancelProvisioning = vi.fn();
      const duringRemoveGuards: Array<{
        assertWriteAllowedPassed: boolean;
        assertWriteError: unknown;
        canRemoveResult: boolean | undefined;
      }> = [];
      const removeWorktreeForSession = vi.fn(
        async (
          id: string,
          options?: { assertWriteAllowed?: () => void; canRemove?: () => Promise<boolean> },
        ) => {
          if (mode === 'during-remove') {
            currentOwner = { owner: 'account-B' };
            let assertWriteAllowedPassed = false;
            let assertWriteError: unknown;
            try {
              options?.assertWriteAllowed?.();
              assertWriteAllowedPassed = true;
            } catch (error) {
              assertWriteError = error;
            }
            const canRemoveResult = await options?.canRemove?.();
            duringRemoveGuards.push({ assertWriteAllowedPassed, assertWriteError, canRemoveResult });
            return;
          }
          removedWorktrees.push(id);
        },
      );
      const deleteUnsentSessionRow = vi.fn(async (id: string) => {
        dbRows.delete(id);
        if (mode === 'during-rollback') {
          currentOwner = { owner: 'account-B' };
        }
        return true;
      });
      const caller = new AbortController();
      const h = botTaskDispatchHarness(
        {},
        {},
        {
          randomUUID: () => `prov-owner-switch-${mode}`,
          getCurrentDbClientSnapshot: () => currentOwner as never,
          handoffProvisioningHolder: {
            beginProvisioning: vi.fn(async () => ({ state: 'provisioning' as const })),
            cancelProvisioning,
            enforceLockIfBlocked: vi.fn(),
            isBlocked: () => true,
          },
          openSession: vi.fn(async (input: { id?: string; body: Record<string, unknown> }) => {
            const id = input.id ?? `prov-owner-switch-${mode}`;
            const row = { ...input.body, id, status: 'active', userSendAt: null, planModeEnabled: false };
            dbRows.set(id, row);
            return { row, value: undefined };
          }),
          deleteUnsentSessionRow,
          getSessionRowSnapshot: async (id: string) => {
            if (mode === 'abort') {
              currentOwner = { owner: 'account-B' };
              caller.abort();
              return dbRows.get(id) ?? null;
            }
            if (mode === 'throw') {
              currentOwner = { owner: 'account-B' };
              return null;
            }
            caller.abort();
            return dbRows.get(id) ?? null;
          },
          maker: {
            getSession: () => undefined,
            getSessionMeta: async (id: string) => ({
              id,
              agentKind: 'claude-code',
              workDir: '/repo',
              model: 'claude-opus-fixture',
            }),
          },
          broadcastSessionCreated: vi.fn(),
          enqueueSendToSessionMessage: vi.fn(async () => undefined),
          worktreeManager: {
            getForSession: () => null,
            listAll: () => [],
            detectCwd: async () => ({ gitInstalled: true, isGitRepo: true, repoRoot: '/repo', isInsideWorktree: false }),
            removeWorktreeForSession,
          },
          resolveHandoffBaseRepo: vi.fn(async () => ({ baseRepo: '/repo' })),
        },
      );

      await h.sendToSessionInternal({
        dispatcherSessionId: 'source',
        message: `Owner switch ${mode}`,
        useWorktree: true,
        signal: caller.signal,
      });

      expect(removedWorktrees).toEqual([]);
      if (mode === 'abort' || mode === 'throw') {
        expect(cancelProvisioning).not.toHaveBeenCalled();
        expect(deleteUnsentSessionRow).not.toHaveBeenCalled();
        expect(removeWorktreeForSession).not.toHaveBeenCalled();
      } else if (mode === 'during-rollback') {
        expect(removeWorktreeForSession).not.toHaveBeenCalled();
      } else {
        expect(removeWorktreeForSession).toHaveBeenCalledTimes(1);
        expect(duringRemoveGuards).toHaveLength(1);
        const [guard] = duringRemoveGuards;
        expect(guard?.assertWriteAllowedPassed).toBe(false);
        expect(guard?.assertWriteError).toBeInstanceOf(Error);
        expect((guard?.assertWriteError as Error).message).toContain('worktree cleanup owner changed');
        expect(guard?.canRemoveResult).toBe(false);
      }
    },
  );

  it.each(['provisioning', 'ready'] as const)(
    'does not roll back session row, provisioning, or worktree when broadcast throws after first-message enqueue succeeds (%s)',
    async (provState) => {
      const dbRows = new Map<string, Record<string, unknown>>();
      const queuedInputs: Array<{ targetSessionId: string; message: string }> = [];
      const cancelProvisioning = vi.fn();
      const deleteUnsentSessionRow = vi.fn(async (id: string) => {
        dbRows.delete(id);
        return true;
      });
      const removeWorktreeForSession = vi.fn(async () => undefined);
      const sessionId = `prov-committed-${provState}`;
      const h = botTaskDispatchHarness(
        {},
        {},
        {
          randomUUID: () => sessionId,
          handoffProvisioningHolder: {
            beginProvisioning: vi.fn(async () => (
              provState === 'provisioning'
                ? { state: 'provisioning' as const }
                : {
                    state: 'ready' as const,
                    meta: {
                      path: '/repo/.worktrees/fast-1',
                      baseRepo: '/repo',
                      sourceBranch: 'main',
                    },
                  }
            )),
            cancelProvisioning,
            enforceLockIfBlocked: vi.fn(),
            isBlocked: () => provState === 'provisioning',
          },
          openSession: vi.fn(async (input: { id?: string; body: Record<string, unknown> }) => {
            const id = input.id ?? sessionId;
            const row = { ...input.body, id, status: 'active', userSendAt: null, planModeEnabled: false };
            dbRows.set(id, row);
            return { row, value: undefined };
          }),
          deleteUnsentSessionRow,
          getSessionRowSnapshot: async (id: string) => dbRows.get(id) ?? null,
          maker: {
            getSession: () => undefined,
            getSessionMeta: async (id: string) => ({
              id,
              agentKind: 'claude-code',
              workDir: provState === 'ready' ? '/repo/.worktrees/fast-1' : '/repo',
              model: 'claude-opus-fixture',
            }),
          },
          broadcastSessionCreated: vi.fn(() => {
            throw new Error('broadcast failed after enqueue');
          }),
          enqueueSendToSessionMessage: vi.fn(async (input: { targetSessionId: string; message: string }) => {
            queuedInputs.push({ targetSessionId: input.targetSessionId, message: input.message });
          }),
          worktreeManager: {
            getForSession: () => null,
            listAll: () => [],
            detectCwd: async () => ({ gitInstalled: true, isGitRepo: true, repoRoot: '/repo', isInsideWorktree: false }),
            removeWorktreeForSession,
          },
          resolveHandoffBaseRepo: vi.fn(async () => ({ baseRepo: '/repo' })),
        },
      );

      const res = await h.sendToSessionInternal({
        dispatcherSessionId: 'source',
        message: `Post-enqueue throw ${provState}`,
        useWorktree: true,
      });

      expect(res).toMatchObject({ ok: false, message: expect.stringContaining('broadcast failed after enqueue') });
      expect(queuedInputs).toEqual([{ targetSessionId: sessionId, message: `Post-enqueue throw ${provState}` }]);
      expect(dbRows.has(sessionId)).toBe(true);
      expect(cancelProvisioning).not.toHaveBeenCalled();
      expect(deleteUnsentSessionRow).not.toHaveBeenCalled();
      expect(removeWorktreeForSession).not.toHaveBeenCalled();
    },
  );

  it.each(['manual', 'route'])('queues task-to-task input for a saved %s pick', async (kind) => {
    const enqueue = vi.fn(async () => undefined);
    const beforeSend = vi.fn(async () => { throw new Error('entered direct-send routing'); });
    const h = botTaskDispatchHarness(
      { canonical: { permissionMode: 'auto', planModeEnabled: false } },
      {},
      { modelChoiceStore: { read: async () => ({ choice: { kind } }) },
        runDesktopModelGroupBeforeSend: beforeSend, enqueueSendToSessionMessage: enqueue },
    );

    const result = await h.sendToSessionInternal({
      targetSessionId: 'canonical', message: 'Check status', clientId: 'saved-pick-input',
    });
    expect(result).toMatchObject({ ok: true, wakeKind: 'queued' });
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      targetSessionId: 'canonical', message: 'Check status',
    }));
    expect(beforeSend).not.toHaveBeenCalled();
  });

  it('queues bot voice handoffs cleanly when model-group reconcile defers until idle', async () => {
    const enqueue = vi.fn(async () => undefined);
    const runModelGroup = vi.fn(async () => ({ switched: false }));
    const h = botTaskDispatchHarness(
      { canonical: { permissionMode: 'auto', planModeEnabled: false } },
      {
        canonical: {
          id: 'canonical',
          agentKind: 'claude-code',
          isTurnRunning: () => true,
          getStatus: () => 'active',
          hasRecyclableProjectResourceDrift: () => false,
        },
      },
      {
        reconcileBotModelRoute: async () => {
          throw new BotRouteWaitingForIdleError(() => false);
        },
        runDesktopModelGroupBeforeSend: runModelGroup,
        enqueueSendToSessionMessage: enqueue,
      },
    );
    const res = await h.dispatchBotSessionMessage({
      targetSessionId: 'canonical',
      clientId: 'voice-task:call-1:u-busy',
      message: 'Check status',
      persistedContent: 'Check status',
      autoReviewUserText: {
        kind: 'agent-request',
        request: {
          sessionId: 'canonical',
          clientId: 'u-busy',
          plainBody: true,
          delegatedText: 'Check status',
        },
      },
      resumeWithStoredPermissionMode: true,
    });
    expect(res).toMatchObject({
      ok: true,
      wakeKind: 'queued',
      queuedMessageId: 'voice-task:call-1:u-busy',
    });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(runModelGroup).not.toHaveBeenCalled();
    expect(h.sentTo).toEqual([]);
  });
});

it.each(['teammate-refusal:fixture', 'child-task-failure:fixture'])(
  'queues host failure receipt %s once and absorbs a replay after it is persisted',
  async (clientId) => {
    const known = new Set<string>();
    const persisted = new Set<string>();
    const enqueue = vi.fn(async ({ clientId: queuedId }: { clientId: string }) => { known.add(queuedId); });
    const h = botTaskDispatchHarness({ creator: { permissionMode: 'auto', planModeEnabled: false } }, {}, {
      getPersistedInputClientIds: async () => persisted,
      awaitAgentInputQueueSnapshotPersistence: async () => {},
      inputCoordinator: { ensureQueueRestored: async () => {}, hasKnownClientId: (_id: string, key: string) => known.has(key) },
      enqueueSendToSessionMessage: enqueue,
    });
    const receipt = { targetSessionId: 'creator', clientId,
      forceQueue: true, message: 'Synthetic stopped task', silent: true };
    for (let i = 0; i < 2; i++) expect(await h.sendToSessionInternal(receipt)).toMatchObject({ ok: true, wakeKind: 'queued' });
    known.clear();
    persisted.add(receipt.clientId);
    expect(await h.sendToSessionInternal(receipt)).toMatchObject({ ok: true, wakeKind: 'queued' });
    expect(enqueue).toHaveBeenCalledTimes(1);
  },
);

describe('group-thread dispatcher reply guidance', () => {
  function setupGroupThreadDispatch(options: {
    authorized?: boolean;
    actorTarget?: Record<string, unknown>;
    groupMemberBotIds?: readonly string[];
    dispatchSessionId?: string;
    routeKey?: string;
    sourceGroup?: { groupId: string; name?: string; messageId?: string; threadRootId?: string };
  } = {}) {
    const sqlite = new Database(':memory:');
    sqlite.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, source TEXT, status TEXT);
      CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, display_name TEXT, status TEXT);
      CREATE TABLE bot_session_links (id TEXT PRIMARY KEY, bot_id TEXT, session_id TEXT, role TEXT, route_key TEXT, archived_at INTEGER);
    `);
    const dispatchSessionId = options.dispatchSessionId ?? 'a-group-thread';
    const insertSession = sqlite.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?)');
    const insertProfile = sqlite.prepare('INSERT INTO bot_profiles VALUES (?, ?, ?)');
    const insertLink = sqlite.prepare('INSERT INTO bot_session_links VALUES (?, ?, ?, ?, ?, ?)');
    insertSession.run(dispatchSessionId, '群话题 A', 'bot', 'active');
    insertSession.run('b-private', 'B 私聊', 'bot', 'active');
    insertSession.run('ordinary-target', '普通任务', 'maker', 'active');
    insertProfile.run('bot-a', 'A', 'active');
    insertProfile.run('bot-b', 'B', 'active');
    insertLink.run('link-a', 'bot-a', dispatchSessionId, 'group', options.routeKey ?? 'group:g-1:access:owner:1:thread:root-1', null);
    insertLink.run('link-b', 'bot-b', 'b-private', 'canonical', null, null);
    const db = { drizzle: drizzle(sqlite) };
    onTestFinished(() => { sqlite.close(); });
    let sourceGroup: { groupId: string; name?: string; messageId?: string; threadRootId?: string } | undefined =
      options.sourceGroup !== undefined ? options.sourceGroup
        : options.authorized === false ? undefined
          : { groupId: 'g-1', name: 'Launch', messageId: 'trigger-1', threadRootId: 'root-1' };
    const groupMemberBotIds = options.groupMemberBotIds ?? ['bot-a', 'bot-b'];
    const resolveGroupActorTarget = vi.fn(async (input: { botId?: string }) => {
      if (options.actorTarget) return options.actorTarget;
      if (!input.botId || !groupMemberBotIds.includes(input.botId)) {
        return { ok: false, reason: 'NOT_GROUP_MEMBER' };
      }
      const isA = input.botId === 'bot-a';
      return {
        ok: true, groupId: 'g-1', groupName: 'Launch', threadRootId: 'root-1',
        actorId: isA ? 'actor-a' : 'actor-b', actorName: isA ? 'A' : 'B',
        sender: 'bot', botId: input.botId,
      };
    });
    const holder = { agentTools: { resolveGroupActorTarget } };
    const actualReadSenderIdentity = loadReadSenderIdentity({
      getDbClient: () => db,
      sessions, botSessionLinks, botProfiles, eq, and, isNull,
      readSessionSenderMessageAnchor: async () => undefined,
      liveSenderAnchorCandidates: () => [],
      parseBotGroupThreadRouteKey,
      readGroupToolSource: () => sourceGroup,
      botGroupChatServiceHolder: holder,
    });
    const wireMessages: string[] = [];
    const liveSession = (id: string) => ({
      id, agentKind: 'claude-code', isTurnRunning: () => false, getStatus: () => 'active',
      getCurrentTurnOrigin: () => undefined,
      sendToSessionHint: { agentKind: 'claude-code' as const, supportsRemote: true },
      send: async (message: unknown, sendOpts: SessionSendOptions) => {
        const content = message && typeof message === 'object' && typeof (message as { content?: unknown }).content === 'string'
          ? (message as { content: string }).content
          : typeof message === 'string' ? message : JSON.stringify(message);
        wireMessages.push(content);
        await sendOpts.onAccepted?.(new AbortController().signal);
        sendOpts.onDispatching?.();
        return { accepted: true };
      },
    });
    const liveSessions: Record<string, ReturnType<typeof liveSession>> = {
      'b-private': liveSession('b-private'),
      'ordinary-target': liveSession('ordinary-target'),
    };
    const h = botTaskDispatchHarness({
      'b-private': { permissionMode: 'auto', planModeEnabled: false },
      'ordinary-target': { permissionMode: 'auto', planModeEnabled: false },
    }, liveSessions, {
      getDbClient: () => db,
      getCurrentDbClientSnapshot: () => db,
      sessions, botSessionLinks, botProfiles, eq, and, isNull,
      readSenderIdentity: actualReadSenderIdentity,
      sessionQueueOriginForDispatcher,
      botGroupChatServiceHolder: holder,
      readGroupToolSource: () => sourceGroup,
      parseBotGroupThreadRouteKey,
      readSessionSenderMessageAnchor: async () => undefined,
      liveSenderAnchorCandidates: () => [],
      buildWireMessageSourceNote,
      shouldPrependMobileClientPromptNote: () => true,
      prependNoteToWireUserMessage,
    });
    return {
      h, wireMessages, resolveGroupActorTarget, actualReadSenderIdentity,
      setSourceGroup: (value: typeof sourceGroup) => { sourceGroup = value; },
    };
  }

  it('sends a group-thread partner reply route to a teammate private chat instead of send_to_session', async () => {
    const setup = setupGroupThreadDispatch();
    const result = await setup.h.sendToSessionInternal({
      targetSessionId: 'b-private',
      dispatcherSessionId: 'a-group-thread',
      message: '请帮我检查发布',
      clientId: 'group-dispatch-1',
    });
    expect(result).toMatchObject({ ok: true, targetSessionId: 'b-private' });
    expect(setup.resolveGroupActorTarget).toHaveBeenCalledWith({
      groupId: 'g-1', threadRootId: 'root-1', sender: 'bot', botId: 'bot-a',
    });
    expect(setup.resolveGroupActorTarget).toHaveBeenCalledWith({
      groupId: 'g-1', threadRootId: 'root-1', sender: 'bot', botId: 'bot-b',
    });
    expect(setup.wireMessages).toHaveLength(1);
    const wire = setup.wireMessages[0]!;
    expect(wire).toContain('在群聊「Launch」(group_id: g-1)的话题里发送');
    expect(wire).toContain('reply_group_thread');
    expect(wire).toContain('group_id="g-1"');
    expect(wire).toContain('target_message_id="root-1"');
    expect(wire).toContain('as_teammate=true');
    expect(wire).toContain('mention_actor_ids=["actor-a"]');
    expect(wire).not.toContain('send_to_session');

    const identity = await setup.actualReadSenderIdentity('a-group-thread', undefined, 'b-private');
    expect(identity).toMatchObject({
      dispatcherBot: { id: 'bot-a', name: 'A' },
      dispatcherGroupThread: {
        groupId: 'g-1', groupName: 'Launch', speakerId: 'actor-a', speakerName: 'A',
        threadRootId: 'root-1', replyAsTeammate: true,
      },
    });
    const ordinaryTarget = await setup.actualReadSenderIdentity('a-group-thread', undefined, 'ordinary-target');
    expect(ordinaryTarget.dispatcherGroupThread).toMatchObject({ groupId: 'g-1', threadRootId: 'root-1' });
    expect(ordinaryTarget.dispatcherGroupThread).not.toHaveProperty('replyAsTeammate');
  });

  it('does not offer reply_group_thread when the enabled target partner is not a joined group member', async () => {
    const setup = setupGroupThreadDispatch({ groupMemberBotIds: ['bot-a'] });
    const result = await setup.h.sendToSessionInternal({
      targetSessionId: 'b-private',
      dispatcherSessionId: 'a-group-thread',
      message: '请已不在群里的伙伴检查发布',
      clientId: 'group-dispatch-not-member',
    });
    expect(result).toMatchObject({ ok: true, targetSessionId: 'b-private' });
    expect(setup.wireMessages).toHaveLength(1);
    const wire = setup.wireMessages[0]!;
    expect(wire).toContain('在群聊「Launch」(group_id: g-1)的话题里发送');
    expect(wire).not.toContain('send_to_session');
    expect(wire).not.toContain('reply_group_thread');
    expect(wire).not.toContain('as_teammate=true');
    expect(wire).not.toContain('mention_actor_ids');
    expect(setup.resolveGroupActorTarget).toHaveBeenCalledWith({
      groupId: 'g-1', threadRootId: 'root-1', sender: 'bot', botId: 'bot-b',
    });

    const identity = await setup.actualReadSenderIdentity('a-group-thread', undefined, 'b-private');
    expect(identity.dispatcherGroupThread).toMatchObject({
      groupId: 'g-1', speakerId: 'actor-a', threadRootId: 'root-1',
    });
    expect(identity.dispatcherGroupThread).not.toHaveProperty('replyAsTeammate');
  });

  it('withholds both reply routes when the group grant or member identity is unavailable', async () => {
    const unauthorized = setupGroupThreadDispatch({ authorized: false });
    expect(await unauthorized.h.sendToSessionInternal({
      targetSessionId: 'b-private', dispatcherSessionId: 'a-group-thread', message: '未授权', clientId: 'group-dispatch-2',
    })).toMatchObject({ ok: true, targetSessionId: 'b-private' });
    expect(unauthorized.resolveGroupActorTarget).not.toHaveBeenCalled();
    expect(unauthorized.wireMessages[0]).toContain('回复不到原会话');
    expect(unauthorized.wireMessages[0]).not.toContain('send_to_session');
    expect(unauthorized.wireMessages[0]).not.toContain('reply_group_thread');

    const missingActor = setupGroupThreadDispatch({ actorTarget: { ok: false, reason: 'NOT_GROUP_MEMBER' } });
    expect(await missingActor.h.sendToSessionInternal({
      targetSessionId: 'b-private', dispatcherSessionId: 'a-group-thread', message: '成员缺失', clientId: 'group-dispatch-3',
    })).toMatchObject({ ok: true, targetSessionId: 'b-private' });
    expect(missingActor.wireMessages[0]).toContain('回复不到原会话');
    expect(missingActor.wireMessages[0]).not.toContain('send_to_session');
    expect(missingActor.wireMessages[0]).not.toContain('reply_group_thread');

    const ordinary = setupGroupThreadDispatch();
    expect(await ordinary.h.sendToSessionInternal({
      targetSessionId: 'ordinary-target', dispatcherSessionId: 'a-group-thread', message: '普通任务', clientId: 'group-dispatch-4',
    })).toMatchObject({ ok: true, targetSessionId: 'ordinary-target' });
    expect(ordinary.wireMessages[0]).toContain('在群聊「Launch」(group_id: g-1)的话题里发送');
    expect(ordinary.wireMessages[0]).not.toContain('send_to_session');
    expect(ordinary.wireMessages[0]).not.toContain('reply_group_thread');
  });

  it('keeps the ordinary reply route for a main-group lane dispatch', async () => {
    const setup = setupGroupThreadDispatch({
      dispatchSessionId: 'a-group-main',
      routeKey: 'group:g-1:access:owner:1',
      sourceGroup: { groupId: 'g-1', name: 'Launch', messageId: 'trigger-1' },
    });
    expect(await setup.h.sendToSessionInternal({
      targetSessionId: 'ordinary-target', dispatcherSessionId: 'a-group-main', message: '请帮我检查发布', clientId: 'group-main-dispatch-1',
    })).toMatchObject({ ok: true, targetSessionId: 'ordinary-target' });
    expect(setup.wireMessages).toHaveLength(1);
    expect(setup.wireMessages[0]).toContain('需要回复时再用');
    expect(setup.wireMessages[0]).toContain('send_to_session');
    expect(setup.wireMessages[0]).toContain('target_session_id="a-group-main"');
    expect(setup.wireMessages[0]).not.toContain('回复不到原会话');
    expect(setup.wireMessages[0]).not.toContain('reply_group_thread');
    expect(setup.resolveGroupActorTarget).not.toHaveBeenCalled();
    const identity = await setup.actualReadSenderIdentity('a-group-main', undefined, 'ordinary-target');
    expect(identity).not.toHaveProperty('dispatcherGroupThread');
    expect(identity).not.toHaveProperty('dispatcherGroupReplyUnavailable');
  });
});

describe('task receipt dispatch through production send admission', () => {
  const receiptText = '任务完成：已修复问题并跑通相关测试。';
  const receipt = (sessionId: string, clientId = 'owner-1') => ({
    kind: 'agent-request' as const,
    request: { sessionId, clientId, plainBody: true as const },
  });
  const dispatchOrigin = (text: string) => ({
    kind: 'session' as const,
    senderSessionId: 'child-task',
    displayText: text,
    dispatchReceipt: { status: 'done' as const },
  });

  it.each(['live', 'resumed'] as const)('queues a verified task receipt for an idle %s target instead of sending directly', async path => {
    const live: Record<string, object> = path === 'live' ? { partner: {
      id: 'partner', agentKind: 'claude-code', remoteHostId: null,
      isTurnRunning: () => false, getStatus: () => 'active',
    } } : {};
    const h = botTaskDispatchHarness({ partner: { permissionMode: 'auto', planModeEnabled: false } }, live, {
      sessionQueueOriginForDispatcher,
    });
    const result = await h.sendToSessionInternal({
      targetSessionId: 'partner',
      dispatcherSessionId: 'child-task',
      message: receiptText,
      origin: dispatchOrigin(receiptText),
      autoReviewUserText: receipt('partner'),
    });
    expect(result).toMatchObject({ ok: true, targetSessionId: 'partner', wakeKind: 'queued' });
    expect(h.scope.enqueueSendToSessionMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      targetSessionId: 'partner',
      message: receiptText,
      autoReviewUserText: receipt('partner'),
      origin: dispatchOrigin(receiptText),
    }));
    expect(h.sendOptions).toEqual([]);
    expect(h.bootstrapped).toEqual([]);
  });

  it.each([
    { label: 'without a dispatch receipt', origin: (text: string) => ({
      kind: 'session' as const, senderSessionId: 'child-task', displayText: text,
    }), autoReviewUserText: receipt('partner') },
    { label: 'for another session', origin: dispatchOrigin, autoReviewUserText: receipt('other-session') },
    { label: 'from a plugin source', origin: dispatchOrigin, autoReviewUserText: receipt('partner'),
      sourcePlugin: { pluginId: 'demo', name: 'Demo' } },
  ])('keeps $label out of the continuation path and clears the live intent', async ({ origin, autoReviewUserText, ...rest }) => {
    const live = { partner: {
      id: 'partner', agentKind: 'claude-code', remoteHostId: null,
      isTurnRunning: () => false, getStatus: () => 'active',
    } };
    const h = botTaskDispatchHarness({ partner: { permissionMode: 'auto', planModeEnabled: false } }, live, {
      sessionQueueOriginForDispatcher,
    });
    const result = await h.sendToSessionInternal({
      targetSessionId: 'partner',
      dispatcherSessionId: 'child-task',
      message: receiptText,
      origin: origin(receiptText),
      autoReviewUserText,
      ...rest,
    });
    expect(result).toMatchObject({ ok: true, targetSessionId: 'partner', wakeKind: 'already-active' });
    expect(h.scope.enqueueSendToSessionMessage).not.toHaveBeenCalled();
    expect(h.sendOptions).toHaveLength(1);
    const opts = h.sendOptions[0]!;
    expect(opts[AUTO_REVIEW_USER_INTENT]).toBe('');
    expect(opts[AUTO_REVIEW_DELEGATED_CONTINUATION]).toBeUndefined();
  });
});
