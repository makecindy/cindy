import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ScriptTarget, transpileModule } from 'typescript';
import { createMessagePersistence, type MessagePersistencePorts } from '../../messagePersistBroadcaster.js';
import { isSessionTurnDispatchBoundaryBusy } from '../sessionTurnActivityTracker.js';
import { UsageLimitAutoResume, isUsageLimitWaitRowCurrent, usageLimitSavedRoute } from '../usageLimitAutoResume.js';
import { createAutomaticContinueEligibility } from '../automaticContinueEligibility.js';
import { CONTINUE_AFTER_ERROR_PROMPT } from '../../../shared/interruptedTurn.js';
import { acceptSharedTurnValue } from '../../remote-agent/sharedTurnValue.js';
import { createGuestProviderRouteBinder } from '../../remote-agent/host/providerAccess.js';
import { bindPoolExecutionRoute, registerSessionSubscriptionAccount } from '../../subscription-accounts/session.js';
import { providerShareGuestPeer } from '@cindy/device-link';
import { BUNDLED_CATALOG, type ProviderView } from '@cindy/model-providers';
import { installCompanyUsageCapture, installExecutionReporting } from '../../usage/companyTokenFacts.js';
import { botLearningTracker } from '../botLearningTracker.js';
import { getPluginHarnessRegistry } from '../../cindy-brain/pluginHarnesses.js';
import { learningTurnIdentity } from '../botLearningFeedback.js';
import { beginScheduledGroupOutput, beginQuietScheduledOutput, setSilencedRunProbe } from '../../scheduler-host/silent-output.js';
import { createTurnNotificationRegistry, isSilencedTurnEvent } from '../turnNotificationState.js';
import { rememberDeviceProviders, resetDeviceProviderFactsForTests } from '../../maker-host/device-provider-facts.js';
import type { TurnUsageContext } from '../turnUsageContext.js';
import { bindTurnUsagePorts } from '../turnUsagePorts.js';
import { Session, type AgentEvent, type AgentSessionHandle } from '@cindy/maker-core';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { XdtHelperToolRegistry } from '../../../../../../packages/lizi-mcps/src/lizi_xdtHelperToolRegistry.js';
import { registerSendToWorkerTool } from '../../../../../../packages/lizi-mcps/src/xdt-helper/send_to_worker.js';
import { createAsyncQueue } from '../../../../../../packages/maker-core/src/agents/shared/async-queue.js';
import { newRuntimeState, translateSdkMessage } from '../../../../../../packages/maker-core/src/agents/claude-code/translator.js';
import { UsageTracker } from '../../../../../../packages/maker-core/src/agents/shared/usage-tracker.js';
import { resolveModelSwitchContextTokens } from '../modelSwitchGateInput.js';
import { createPiTranslateContext, translatePiEvent } from '../../../../../../packages/maker-core/src/agents/pi/translator.js';
import { openAcpSession } from '../../../../../../packages/maker-core/src/agents/acp/session.js';
import type { AcpLineTransport } from '../../../../../../packages/maker-core/src/agents/acp/line-transport.js';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { createDrizzleProxy } from '../../localDb/client/drizzleProxy.js';
import type { DbTransport } from '../../localDb/client/DbTransport.js';
import * as activeTurnMarkers from '../../localDb/sessionActiveTurn.js';
import { createAutoResumeTurnEnd } from '../autoResumeTurnEnd.js';
import { createRemoteAgentHandle } from '../../remote-agent/controller/proxyHandle.js';
import { ExecutorWorkspace } from '../../remote-agent/executor/workspace.js';
import { AgentInputCoordinator } from '../agent-input-coordinator.js';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import { handleSessionEvent, type SessionEventDependencies } from '../sessionEventPipeline.js';
import { flushSessionPiTurnUsage, retryPendingPiUsageReceipts } from '../piUsageReceipts.js';
import { setCurrentDbClient, clearCurrentDbClient } from '../../localDb/client/current.js';
import type { DbClient } from '../../localDb/client/DbClient.js';
import type { PiUsageWrite } from '../../localDb/worker/opHandlers/piUsageTx.js';
import * as broadcastTap from '../../device-link/broadcast-tap.js';
import { createBotCompactRuntimeRefreshCoordinator } from '../botCompactRuntimeRefresh.js';
import { createContextOverflowRollover } from '../contextOverflowRollover.js';
import { setMainLocale } from '../../i18n.desktop.js';
import { installSessionTurnObserver } from '../sessionTurnObserver.js';
import { onChannelTurn } from '../channelTurnSignal.js';
import { createSessionBindingLifecycle, runSessionCloseCleanup } from '../sessionBindingLifecycle.js';
import { SessionListActivityTracker, SessionTurnActivityTracker } from '../sessionTurnActivityTracker.js';
import { ProductTurnWallClockTracker, ProductTurnUsageTargetTracker } from '../turnWallClock.js';
import { ClaudeOutputLagTimingGuard } from '../../usage/modelUsageDelta.js';
import { createWorkerTurnStartSequencer } from '../workerTurnStartSequencer.js';
import type { BotGroupLaneTerminal } from '../botGroupChatService.js';
import { activeBotGroupInputId, settleStoppedBotGroupTurn } from '../botGroupRuntimeFailure.js';
import { confirmSessionStop } from '../explicitStopDiagnostics.js';
import { createChatExecutionLifecycle } from '../chatExecutionLifecycle.js';
import { createChatExecutionSettlement } from '../chatExecutionSettlement.js';
import { AutoResumeBookkeeping, type OrcaSuppressedTerminal } from '../autoResumeBookkeeping.js';
import { createDeferredProductTurnFailureGate, createProductTurnFailureFinalizer } from '../productTurnFailureOwner.js';
import { createProviderGroupHeldTurnErrors } from '../../provider-group/heldTurnErrors.js';
import { createProviderGroupHeldWorkerTerminals } from '../../provider-group/heldWorkerTerminals.js';
import { isGatewayProxyTokenRecoveryErrorEventForProvider } from '../gatewayProxyTokenRecovery.js';
import { GATEWAY_PROXY_TOKEN_INVALID_REASON } from '@cindy/maker-shared/error-redaction';
import { reportCindyGatewayKeyRejectedForCurrentKey } from '../../model-access/gatewayKeyRejection.js';
import { GIT_SETTLEMENT_SEQUENCES } from './gitBaselineSettlementSequences.js';

const effects = vi.hoisted(() => {
  const calls: string[] = [];
  const fns = new Map<string, ReturnType<typeof vi.fn>>();
  function fn(name: string) {
    if (!fns.has(name))
      fns.set(
        name,
        vi.fn(() => {
          calls.push(name);
        }),
      );
    return fns.get(name)!;
  }
  return { calls, fns, fn };
});
vi.mock('../../maker-host/model-discovery/xai.js', () => ({
  discardXaiModelsDiskCache: vi.fn(async () => {}),
}));

vi.mock('../../model-access/gatewayKeyRejection.js', () => ({
  reportCindyGatewayKeyRejectedForCurrentKey: vi.fn(),
}));
vi.mock('../../local-model-runtime/preflight.js', () => ({
  ensureManagedOllamaReadyForSession: effects.fn('ensureManagedOllamaReadyForSession'),
}));

vi.mock('../../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../maker-host/auth-adapters.js', () => ({
  readClaudeApiKey: effects.fn('readClaudeApiKey'),
}));
vi.mock('../../sessionSpendBroadcaster.js', () => ({
  broadcastSessionSpend: effects.fn('broadcastSessionSpend'),
  broadcastSessionTokens: effects.fn('broadcastSessionTokens'),
  recordSessionTurnSpend: effects.fn('recordSessionTurnSpend'),
  recordSessionTurnTokens: effects.fn('recordSessionTurnTokens'),
  recordSessionContextSnapshot: effects.fn('recordSessionContextSnapshot'),
}));
vi.mock('../../localDb/client/current.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../localDb/client/current.js')>(),
  getDbClient: effects.fn('getDbClient'),
}));
vi.mock('../../turnCostBroadcaster.js', () => ({
  recordSchedulerTurnCost: effects.fn('recordSchedulerTurnCost'),
  recordTurnUsageOnMessage: effects.fn('recordTurnUsageOnMessage'),
  codexUsageToTokens: effects.fn('codexUsageToTokens'),
  piUsageToTokens: effects.fn('piUsageToTokens'),
}));
vi.mock('../../modelMismatchBroadcaster.js', () => ({
  recordModelMismatchOnMessage: effects.fn('recordModelMismatchOnMessage'),
}));
vi.mock('../../usage/claudeAccountUsage.js', () => ({
  triggerClaudeAccountUsageRefresh: effects.fn('triggerClaudeAccountUsageRefresh'),
}));
vi.mock('../../usage/modelPricing.js', () => ({
  getGatewayModelPricing: effects.fn('getGatewayModelPricing'),
  isModelPricingRefreshInFlight: effects.fn('isModelPricingRefreshInFlight'),
  getGatewayAccountCurrency: effects.fn('getGatewayAccountCurrency'),
  getGatewayModelPricingForModel: effects.fn('getGatewayModelPricingForModel'),
  getModelPriceQuote: effects.fn('getModelPriceQuote'),
}));
vi.mock('../../usage/referenceModelPricingCore.js', async () => await import('../../usage/referenceModelPricing.js'));
vi.mock('../../usage/referenceModelPricing.js', () => ({
  readModelPriceOverridesSnapshot: effects.fn('readModelPriceOverridesSnapshot'),
  getClaudeSubscriptionValuePrice: effects.fn('getClaudeSubscriptionValuePrice'),
  getCodexSubscriptionValuePrice: effects.fn('getCodexSubscriptionValuePrice'),
  getReferenceModelPricing: effects.fn('getReferenceModelPricing'),
  getCodexProviderSubscriptionValuePrice: effects.fn('getCodexProviderSubscriptionValuePrice'),
  getSubscriptionDirectValuePrice: effects.fn('getSubscriptionDirectValuePrice'),
}));
vi.mock('../../usage/ledgerCurrency.js', () => ({
  currentLedgerCurrency: effects.fn('currentLedgerCurrency'),
  isLedgerCurrencyKnown: effects.fn('isLedgerCurrencyKnown'),
  LEDGER_CURRENCY_FALLBACK: 'USD',
}));
vi.mock('../usage.js', () => ({
  triggerClaudeSubscriptionUsageRefresh: effects.fn('triggerClaudeSubscriptionUsageRefresh'),
  triggerCodexAccountUsageRefresh: effects.fn('triggerCodexAccountUsageRefresh'),
  triggerXaiSubscriptionUsageRefresh: effects.fn('triggerXaiSubscriptionUsageRefresh'),
}));
vi.mock('../../usageBroadcaster.js', () => ({
  rebroadcastTodaySpend: effects.fn('rebroadcastTodaySpend'),
  recordModelTurnUsage: effects.fn('recordModelTurnUsage'),
  recordTurnSpend: effects.fn('recordTurnSpend'),
  rebroadcastCodexTodayUsage: effects.fn('rebroadcastCodexTodayUsage'),
  recordCodexTurnUsage: effects.fn('recordCodexTurnUsage'),
  recordCodexAccountUsageSnapshot: effects.fn('recordCodexAccountUsageSnapshot'),
}));
vi.mock('../schedule.js', () => ({
  broadcastSchedulerChanged: effects.fn('broadcastSchedulerChanged'),
}));
vi.mock('../../usage/subscriptionCapacityQuota.js', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  markLocalCapacityTurnInFlight: effects.fn('markLocalCapacityTurnInFlight'),
  settleLocalCapacityTurn: effects.fn('settleLocalCapacityTurn'),
  beginLocalCapacityBooking: effects.fn('beginLocalCapacityBooking'),
}));
vi.mock('../../maker-host/session-provider-store.js', () => ({
  getSessionProvider: effects.fn('getSessionProvider'),
  setSessionProvider: vi.fn(),
  clearSessionProvider: vi.fn(),
}));
vi.mock('../../maker-host/active-catalog.js', () => ({
  getActiveCatalog: effects.fn('getActiveCatalog'),
}));
vi.mock('../../maker-host/claude-session-route-registry.js', () => ({
  readClaudeSessionRoute: effects.fn('readClaudeSessionRoute'),
}));
vi.mock('../../maker-host/codex-proxy-host.desktop.js', () => ({
  getCodexProxyAuthInjection: effects.fn('getCodexProxyAuthInjection'),
}));
vi.mock('../../maker-host/provider-route.js', () => ({
  isUserProviderSession: effects.fn('isUserProviderSession'),
}));
vi.mock('../../messagePersistBroadcaster.desktop.js', () => ({
  reserveTurnErrorPersistId: effects.fn('reserveTurnErrorPersistId'),
  backgroundTurnPredatesSessionClear: effects.fn('backgroundTurnPredatesSessionClear'),
  noteAgentMeta: effects.fn('noteAgentMeta'),
  noteTurnStarted: effects.fn('noteTurnStarted'),
  enqueueDurableWrite: effects.fn('enqueueDurableWrite'),
  flushAssistantBlock: effects.fn('flushAssistantBlock'),
  onAssistantTextEvent: effects.fn('onAssistantTextEvent'),
  getSessionTextSnapshot: effects.fn('getSessionTextSnapshot'),
  promotePluginProgress: effects.fn('promotePluginProgress'),
  onAssistantAttemptFailure: effects.fn('onAssistantAttemptFailure'),
  onAssistantSamplingAccepted: effects.fn('onAssistantSamplingAccepted'),
  onStandaloneTextEvent: effects.fn('onStandaloneTextEvent'),
  onEngineUserMessage: effects.fn('onEngineUserMessage'),
  onAgentTaskUpdateEvent: effects.fn('onAgentTaskUpdateEvent'),
  onThinkingEvent: effects.fn('onThinkingEvent'),
  onToolResultEvent: effects.fn('onToolResultEvent'),
  onToolResultFullEvent: effects.fn('onToolResultFullEvent'),
  persistToolProcessMedia: effects.fn('persistToolProcessMedia'),
  onToolUseEvent: effects.fn('onToolUseEvent'),
  consumeLastAssistantPersistId: effects.fn('consumeLastAssistantPersistId'),
  consumeLastTopLevelAssistantPersistId: effects.fn('consumeLastTopLevelAssistantPersistId'),
  drainPersistQueue: effects.fn('drainPersistQueue'),
  flushOrphanToolResults: effects.fn('flushOrphanToolResults'),
  isSuccessfulCodexDoneEventData: effects.fn('isSuccessfulCodexDoneEventData'),
  markAssistantTurnCompleted: effects.fn('markAssistantTurnCompleted'),
  markSilentHandoffCompleted: effects.fn('markSilentHandoffCompleted'),
  markAssistantTurnFailed: effects.fn('markAssistantTurnFailed'),
  markTurnTriggersSilenced: effects.fn('markTurnTriggersSilenced'),
  clearCodexPlanRowsForSession: effects.fn('clearCodexPlanRowsForSession'),
  persistAcpPlanTerminal: effects.fn('persistAcpPlanTerminal'),
  persistCodexPlanOnDone: effects.fn('persistCodexPlanOnDone'),
  persistCodexPlanOnTerminalError: effects.fn('persistCodexPlanOnTerminalError'),
  preserveTurnPersistStateForBackground: effects.fn('preserveTurnPersistStateForBackground'),
  onTurnErrorEvent: effects.fn('onTurnErrorEvent'),
  releaseReservedTurnErrorPersistId: effects.fn('releaseReservedTurnErrorPersistId'),
  resetTurnPersistState: effects.fn('resetTurnPersistState'),
  saveTurnStartedAtForDeferred: effects.fn('saveTurnStartedAtForDeferred'),
}));
vi.mock('../../maker-host/claude-session-background-activity.js', async (importOriginal) => ({
  hasWorkingBackgroundCommand: (
    await importOriginal<typeof import('../../maker-host/claude-session-background-activity.js')>()
  ).hasWorkingBackgroundCommand,
  noteClaudeSessionBackgroundCommandWork: effects.fn('noteClaudeSessionBackgroundCommandWork'),
  noteClaudeSessionTurnState: effects.fn('noteClaudeSessionTurnState'),
  observePluginEngineEvent: effects.fn('observePluginEngineEvent'),
}));
vi.mock('../../subagentObservationRewindFence.js', () => ({
  noteSubagentObservationTurnStarted: effects.fn('noteSubagentObservationTurnStarted'),
  captureSubagentObservationGeneration: effects.fn('captureSubagentObservationGeneration'),
  enqueueSubagentObservationWrite: effects.fn('enqueueSubagentObservationWrite'),
}));
vi.mock('../../localDb/ipc/sessions.js', () => ({
  persistSessionFields: effects.fn('persistSessionFields'),
}));
vi.mock('../../localDb/sessionActiveTurn.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../localDb/sessionActiveTurn.js')>(),
  markSessionTurnStarted: effects.fn('markSessionTurnStarted'),
}));
vi.mock('../../remote-ssh/index.js', () => ({
  isCcMgrUpgradeInFlight: effects.fn('isCcMgrUpgradeInFlight'),
}));
vi.mock('../promptPredictionStopLedger.js', () => ({
  clearPromptPredictionSessionStopped: effects.fn('clearPromptPredictionSessionStopped'),
}));
vi.mock('../../turn-change-set/store.js', () => ({
  finalizeTurnChangeSet: effects.fn('finalizeTurnChangeSet'),
}));
vi.mock('../../maker-host/session-effort-store.js', () => ({
  getSessionFastMode: effects.fn('getSessionFastMode'),
}));
vi.mock('../../maker-host/claude-gateway-error-observer.js', () => ({
  consumeClaudeOpusPlanMismatch: effects.fn('consumeClaudeOpusPlanMismatch'),
}));
vi.mock('../../maker-host/catalog-to-descriptors.js', () => ({
  resolveVerifiedContextWindow: effects.fn('resolveVerifiedContextWindow'),
}));
vi.mock('../../localDb/subagentRuns.js', () => ({
  persistSubagentTaskUpdate: effects.fn('persistSubagentTaskUpdate'),
}));
vi.mock('../../localDb/ipc/subagentRuns.js', () => ({
  broadcastSubagentRunsChanged: effects.fn('broadcastSubagentRunsChanged'),
}));
vi.mock('../../sessionTaskSummary.js', () => ({
  maybeGenerateSessionTaskSummary: effects.fn('maybeGenerateSessionTaskSummary'),
  refreshSessionListPreview: effects.fn('refreshSessionListPreview'),
}));
vi.mock('../../cindy-brain/index.js', () => ({
  hasEnabledGhostAssistantHook: effects.fn('hasEnabledGhostAssistantHook'),
  runGhostAssistantReplyHook: effects.fn('runGhostAssistantReplyHook'),
}));
vi.mock('../../cindy-brain/subscriptionGateway.js', () => ({
  withGhostAssistantHookModel: effects.fn('withGhostAssistantHookModel'),
}));
vi.mock('../../maker-host/model-route-guard-live.js', () => ({
  verdictForModelRoute: effects.fn('verdictForModelRoute'),
}));

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function microtasks() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

function event(
  type: AgentEvent['type'],
  data: unknown = {},
  extra: Partial<AgentEvent> = {},
): AgentEvent {
  return { type, source: 'codex', data, ...extra } as AgentEvent;
}

const actualSnapshotWriter = await vi.importActual<typeof import('../../sessionSpendBroadcaster.js')>('../../sessionSpendBroadcaster.js');

function captureContextWrites() {
  const sqlite = new Database(':memory:');
  sqlite.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, context_tokens INTEGER,
    context_window INTEGER, context_window_runtime INTEGER);
    INSERT INTO sessions VALUES ('task', 579216, 272000, 272000);`);
  const transport: DbTransport = {
    async send<R>(op: string, args: unknown): Promise<R> {
      const { sql, params } = args as { sql: string; params: unknown[] };
      const statement = sqlite.prepare(sql);
      return (op === 'run' ? statement.run(...params) : op === 'rawGet'
        ? statement.raw().get(...params) : statement.raw().all(...params)) as R;
    },
    on() {}, onTerminated() {}, async close() {},
  };
  const unexpectedDbCall = async (): Promise<never> => { throw new Error('Expected snapshot Drizzle path'); };
  const db: DbClient = {
    drizzle: createDrizzleProxy(transport),
    query: unexpectedDbCall, queryOne: unexpectedDbCall, exec: unexpectedDbCall, tx: unexpectedDbCall,
    vecAvailable: false, async dispose() {},
  };
  const writes: Promise<void>[] = [];
  setCurrentDbClient(db, 'compaction-test');
  effects.fn('getDbClient').mockReturnValue(db);
  effects.fn('recordSessionContextSnapshot').mockImplementation((id, tokens, window) => {
    effects.calls.push('recordSessionContextSnapshot');
    const write = actualSnapshotWriter.recordSessionContextSnapshot(id as string, tokens as number, window as number);
    writes.push(write);
    return write;
  });
  return { sqlite, db, writes };
}

function harness(remoteHandle?: AgentSessionHandle, agentKind: Session['agentKind'] = 'codex', turnStallMs = 0) {
  const log = {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: () => log,
  };
  const ended = deferred();
  const handle = remoteHandle ?? {
    id: 'provider',
    agentKind: 'codex',
    model: 'test-model',
    send: vi.fn(async () => {}),
    close: vi.fn(async () => {
      ended.resolve();
    }),
    setInteractionResolver: vi.fn(),
    async *events() {
      await ended.promise;
      yield* [] as AgentEvent[];
    },
  } as unknown as AgentSessionHandle;
  const session = new Session({
    id: 'task',
    agentKind,
    workDir: '/unused',
    handle,
    capabilities: {} as never,
    logger: log,
    turnStallMs,
  });
  const activity = new SessionTurnActivityTracker();
  const listActivity = new SessionListActivityTracker(effects.fn('list-activity'));
  const failureGate = createDeferredProductTurnFailureGate();
  const isCurrentOwner = (owner: Parameters<typeof failureGate.defer>[0]) =>
    owner.session === session && owner.instanceId === session.instanceId &&
    owner.generation === session.getTurnGeneration();
  const deps = {
    onPluginTaskTerminal: vi.fn(),
    onSuccessfulProductTurn: vi.fn(async () => {}),
    onUnsuccessfulProductTurn: vi.fn(createProductTurnFailureFinalizer({
      gate: failureGate,
      isCurrentOwner,
      commitActivity: (sessionId) => listActivity.commit(sessionId),
      settlePluginTasks: () => {},
      interrupt: async () => {},
    })),
    deferUnsuccessfulProductTurn: (owner: Parameters<typeof failureGate.defer>[0]) => failureGate.defer(owner),
    log,
    botCompactRuntimeRefreshCoordinator: { noteBoundary: vi.fn() },
    wireNoteMemory: { compact: vi.fn() },
    attemptBotCompactRuntimeRefresh: vi.fn(),
    isFencedStaleSessionTerminal: vi.fn(() => false),
    redactEventForRenderer: vi.fn((value: AgentEvent): AgentEvent => ({ ...value, data: { redacted: true } })),
    interruptedTurnAutoResumeGuard: {
      noteAttemptEvent: vi.fn(),
      noteTurnStarted: vi.fn(),
      noteAttemptSettled: vi.fn(),
      noteProgress: vi.fn(() => true),
      hasObservedProgress: vi.fn(() => false),
    },
    handleAgentIslandInteractionDismissed: vi.fn(),
    clearPendingInteraction: vi.fn(() => null),
    defaultDecisionForPending: vi.fn(),
    persistInteractionDecision: vi.fn(),
    broadcastToAllWindows: effects.fn('broadcast'),
    deliverCodexGeneratedImage: vi.fn<(sessionId: string, event: AgentEvent) => Promise<readonly AgentEvent[]>>(async () => []),
    autoResumeBookkeeping: {
      discardReplacementProvenByProviderEvent: vi.fn(),
      clearFailedTurnCompletionTail: vi.fn(),
      settleOutcome: vi.fn(),
      noteFailedTurnCompletionTail: vi.fn(),
      stashSuppressedError: vi.fn(),
      stashOrcaSuppressedTerminal: vi.fn(() => true),
      stashBotGroupSuppressedTerminal: vi.fn(() => true),
      consumeFailedTurnCompletionTail: vi.fn(() => false),
      hasSuppressedError: vi.fn(() => false),
    },
    pendingFailedTurnAssistantPersistId: new Map<string, string>(),
    silentStopAutoResumeGuard: { noteTurnStarted: vi.fn(), noteProgress: vi.fn() },
    sessionTurnActivityTracker: activity,
    sessionListActivityTracker: listActivity,
    productTurnWallClockTracker: new ProductTurnWallClockTracker(),
    productTurnUsageTargetTracker: new ProductTurnUsageTargetTracker(),
    advanceSessionTurnBoundaryGeneration: vi.fn(() => 1),
    gitSnapshotCoordinator: {
      hasPendingTurnStart: vi.fn(() => false),
      onTurnStart: effects.fn('git-start'),
      onTurnEnd: effects.fn('git-end'),
      onTurnAbort: effects.fn('git-abort'),
    },
    workerTurnStartSequencer: createWorkerTurnStartSequencer(log),
    orcaTeamServiceForEvents: {
      handleWorkerTurnStarted: effects.fn('worker-start'),
      captureWorkerText: vi.fn(),
      captureWorkerTerminalTurn: vi.fn(() => ({ owner: 'old-turn' })),
      noteWorkerProductTerminal: vi.fn(),
      handleWorkerTerminalTurn: effects.fn('worker-terminal'),
    },
    turnModelPromiseBySession: new Map<string, Promise<string>>(),
    readSessionModelForUsage: vi.fn(async () => 'test-model'),
    turnUsageContextBySession: new Map<string, TurnUsageContext>(),
    silentStopTurnLeaseGate: { turnLeaseIdForEvent: vi.fn(() => 'instance:1') },
    agentInputCoordinatorHolder: {
      getActiveInputClientId: vi.fn((): string | null => null),
      getAcceptedInputProvenance: vi.fn((): { clientId: string; autoResume?: boolean; retrySourceClientId?: string } | null => null),
      getActiveInputClientIds: vi.fn((): string[] => []),
      getPendingSteerAcceptance: vi.fn((): Promise<boolean> | undefined => undefined),
      isActiveTaskCoordination: vi.fn(() => false),
      getQueueControlSnapshot: vi.fn(() => ({ pendingQueue: [] as unknown[] })),
      onTurnEvent: vi.fn(),
      bindErrorPersistId: vi.fn(),
      noteSuppressedTerminalError: vi.fn(),
      onExternalTurnSettled: vi.fn(),
      wakeSession: vi.fn(),
      isAutoResumePending: vi.fn(() => false),
      isAutoResumeDeferred: vi.fn(() => false),
      isExecutionPaused: vi.fn(() => false),
      getProviderGroupSwitchHoldId: vi.fn((): number | null => null),
      getAutoResumeAttemptToken: vi.fn(() => 5),
      getAutoResumeDeferredOwner: vi.fn(() => null),
    },
    handleSilentStopTurnEnd: vi.fn(async () => {}),
    isRemoteAuthRetryErrorEvent: vi.fn(() => false),
    isGatewayProxyTokenRecoveryErrorEvent: vi.fn<(sessionId: string, event: AgentEvent) => boolean>(() => false),
    isCodexLocalRequestBodyLimitRecoveryEligible: vi.fn<(sessionId: string) => boolean>(() => true),
    reportAgentCindyGatewayKeyRejected: vi.mocked(reportCindyGatewayKeyRejectedForCurrentKey),
    overflowSuppressedBroadcasts: new Map(),
    handleAgentIslandEventAfterBroadcast: effects.fn('island'),
    notifyGoalIdleAfterTurnSettled: vi.fn(() => {
      expect(activity.isSessionInTurn('task')).toBe(false);
      effects.calls.push('goal');
    }),
    settlePendingCredentialSwitch: effects.fn('credentials'),
    settlePendingSessionRuntimeControlHolder: effects.fn('runtime'),
    deferredCodexRestartHolder: null,
    refreshRemoteCodexMcpOnTurnSettledHolder: null,
    markTurnEndedAfterPersistDrain: effects.fn('turn-drain'),
    recordTurnInboxPolicy: vi.fn(),
    noteTurnEndHeldForAutoResume: effects.fn('hold-turn-end'),
    clearHeldTurnEndForAutoResume: effects.fn('clear-turn-end-hold'),
    noteSessionListActivity: effects.fn('list-activity'),
    contextOverflowRolloverHolder: null,
    lastReportedModelUsageBySession: new Map(),
    claudeOutputLagTimingGuard: new ClaudeOutputLagTimingGuard(),
    lastReportedCostUsdBySession: new Map<string, number>(),
    unpricedSubscriptionValueMarker: (currency: 'USD' | 'CNY' = 'USD') => ({
      amount: 0,
      currency,
      approximate: true,
      kind: 'value-estimate',
      estimateReasons: ['subscription-value'],
    }),
  };
  const dependencies = deps as unknown as SessionEventDependencies;
  const emit = (value: AgentEvent) => handleSessionEvent(dependencies, session, value);
  return {
    deps,
    dependencies,
    activity,
    session,
    handle,
    emit,
    settleDeferredFailure: (data: unknown) => failureGate.settle('task', isCurrentOwner,
      owner => { void deps.onUnsuccessfulProductTurn('task', owner); }, { data }),
    dispose: async () => {
      activity.deleteSession('task');
      listActivity.deleteSession('task');
      await session.close();
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  for (const [name, fn] of effects.fns)
    fn.mockReset().mockImplementation(() => {
      effects.calls.push(name);
    });
  effects.calls.length = 0;
  for (const name of [
    'drainPersistQueue',
    'recordModelTurnUsage',
    'recordTurnUsageOnMessage',
    'recordSchedulerTurnCost',
    'persistSessionFields',
    'getGatewayModelPricingForModel',
  ])
    effects.fn(name).mockResolvedValue(undefined);
  effects.fn('getActiveCatalog').mockReturnValue({ providers: [] });
  effects.fn('currentLedgerCurrency').mockReturnValue('USD');
  effects.fn('isLedgerCurrencyKnown').mockReturnValue(true);
  effects.fn('reserveTurnErrorPersistId').mockImplementation(() => {
    effects.calls.push('reserve');
    return 'error-row';
  });
  effects.fn('onAssistantTextEvent').mockReturnValue('assistant-row');
  effects.fn('onToolUseEvent').mockReturnValue('tool-row');
  effects.fn('isSuccessfulCodexDoneEventData').mockReturnValue(true);
  effects.fn('verdictForModelRoute').mockResolvedValue({ kind: 'pass' });
});
afterEach(() => {
  setMainLocale('en');
  vi.clearAllTimers();
  vi.useRealTimers();
});

function ordered(...names: string[]) {
  let previous = -1;
  for (const name of names) {
    const index = effects.calls.indexOf(name);
    expect(index, name).toBeGreaterThan(previous);
    previous = index;
  }
}

describe('production Session event pipeline', () => {
  it('binds the reserved error row to the snapshot owner before broadcasting it', async () => {
    const current = harness();
    current.deps.redactEventForRenderer.mockImplementation(value => value);
    try {
      current.emit(event('error', { message: 'failed', isTerminal: true }));
      expect(current.deps.agentInputCoordinatorHolder.bindErrorPersistId)
        .toHaveBeenCalledWith('task', 'error-row', 'failed');
      const delivered = current.deps.broadcastToAllWindows.mock.calls.find(
        ([channel]) => channel === 'maker:event',
      );
      expect(delivered?.[1]).toMatchObject({ persistId: 'error-row' });
    } finally { await current.dispose(); }
  });

  it('wakes queued input after the foreground ends with background work still running', async () => {
    const current = harness();
    const input = current.deps.agentInputCoordinatorHolder;
    try {
      current.emit(event('status', { isRunning: true }, { source: 'claude-code' }));
      current.emit(event('text', { text: 'waiting', isFinal: true }, { source: 'claude-code' }));
      expect(input.wakeSession).not.toHaveBeenCalled();
      current.emit(event('done', {}, { source: 'claude-code', turnContinuationId: 1 }));
      expect(input.wakeSession.mock.calls).toEqual([['task', 'turn-continuation-boundary']]);
      expect(input.onTurnEvent).not.toHaveBeenCalled();
      expect(input.onExternalTurnSettled).not.toHaveBeenCalled();
      current.emit(event('done', {}, { source: 'claude-code' }));
      expect(input.wakeSession).toHaveBeenCalledTimes(1);
      expect(input.onTurnEvent).toHaveBeenCalledTimes(1);
    } finally { await current.dispose(); }
  });

  it('retains gateway and pending-tool diagnostics for watchdog consumers', async () => {
    const h = harness();
    h.deps.redactEventForRenderer.mockImplementation(value => value);
    const data = { message: 'The model connection has been retrying for 120s without making progress. (HTTP 502)',
      reason: 'codex_reconnect_stalled', errorStatus: 502, pendingToolCount: 1, isTerminal: true, idleMs: 120000 };
    try {
      h.emit(event('error', data));
      await microtasks();
      expect(h.deps.agentInputCoordinatorHolder.onTurnEvent).toHaveBeenCalledWith(
        'task', 'error', data.message, expect.objectContaining({ reason: data.reason, errorStatus: 502, pendingToolCount: 1 }), expect.any(Object),
      );
      expect(h.deps.broadcastToAllWindows).toHaveBeenCalledWith('maker:event', expect.objectContaining({
        event: expect.objectContaining({ type: 'error', data }),
      }));
      expect(effects.fn('onTurnErrorEvent')).toHaveBeenCalledWith('task', data, null, 'error-row');
    } finally { await h.dispose(); }
  });

  it('accepts only provider-confirmed sampling items and releases the remainder at done', async () => {
    const current = harness();
    try {
      current.emit(event('tool_result_full', { toolUseId: 'command', fullText: 'done', assistantSamplingAccepted: { agentMessageIds: ['item-a'] } }));
      expect(effects.fn('onAssistantSamplingAccepted')).toHaveBeenCalledWith('task', ['item-a']);
      expect(current.deps.broadcastToAllWindows).toHaveBeenCalledWith('maker:event', expect.objectContaining({ event: expect.objectContaining({ type: 'tool_result_full' }) }));
      current.emit(event('tool_result', { toolUseIds: ['search'], summary: 'search done' }));
      expect(effects.fn('onAssistantSamplingAccepted')).toHaveBeenCalledTimes(1);
      current.emit(event('done', {}));
      expect(effects.fn('onAssistantSamplingAccepted')).toHaveBeenLastCalledWith('task');
    } finally { await current.dispose(); }
  });

  it.each(['auth', 'gateway', 'overflow'] as const)(
    'commits held %s activity once at its original end only when recovery finally fails', async recovery => {
      const current = harness();
      const result = deferred<boolean>();
      const failure = { message: 'context length exceeded', reason: 'context_length_exceeded', isTerminal: true };
      if (recovery === 'auth') current.deps.isRemoteAuthRetryErrorEvent.mockReturnValue(true);
      if (recovery === 'gateway') current.deps.isGatewayProxyTokenRecoveryErrorEvent.mockReturnValue(true);
      if (recovery === 'overflow') {
        (current.deps as { contextOverflowRolloverHolder: unknown }).contextOverflowRolloverHolder = {
          claim: () => 'claimed', tryRecover: () => result.promise,
        };
      }
      try {
        vi.setSystemTime(40_000);
        current.emit(event('error', failure));
        await microtasks();
        expect(current.deps.noteSessionListActivity).not.toHaveBeenCalled();
        vi.setSystemTime(45_000);
        if (recovery === 'overflow') result.resolve(false);
        else expect(current.settleDeferredFailure(failure)).toBe(true);
        await microtasks();
        expect(current.deps.noteSessionListActivity).toHaveBeenCalledExactlyOnceWith('task', 40_000);
        expect(current.settleDeferredFailure(failure)).toBe(false);
        expect(current.deps.noteSessionListActivity).toHaveBeenCalledTimes(1);
      } finally { await current.dispose(); }
    },
  );

  it.each([
    { recovery: 'auth', recovered: true },
    { recovery: 'overflow', recovered: true },
    { recovery: 'overflow', recovered: false },
  ])('does not commit held activity after a recovery dispatch ($recovery, recovered=$recovered)', async ({ recovery, recovered }) => {
    const current = harness();
    const result = deferred<boolean>();
    const failure = { message: 'context length exceeded', reason: 'context_length_exceeded', isTerminal: true };
    if (recovery === 'auth') current.deps.isRemoteAuthRetryErrorEvent.mockReturnValue(true);
    else {
      (current.deps as { contextOverflowRolloverHolder: unknown }).contextOverflowRolloverHolder = {
        claim: () => 'claimed', tryRecover: () => result.promise,
      };
    }
    try {
      current.emit(event('error', failure));
      await current.session.send('continue');
      current.emit(event('status', { isRunning: true }, {
        sessionInstanceId: current.session.instanceId,
        sessionTurnGeneration: current.session.getTurnGeneration(),
      }));
      result.resolve(recovered);
      await microtasks();
      expect(current.settleDeferredFailure(failure)).toBe(false);
      expect(current.deps.noteSessionListActivity).not.toHaveBeenCalled();
      vi.setSystemTime(45_000);
      current.emit(event('done', {}, {
        sessionInstanceId: current.session.instanceId,
        sessionTurnGeneration: current.session.getTurnGeneration(),
      }));
      expect(current.deps.noteSessionListActivity).toHaveBeenCalledExactlyOnceWith('task', 45_000);
    } finally { await current.dispose(); }
  });

  it('holds the capacity baseline while a foreground turn is in flight and settles it when the turn ends', async () => {
    const current = harness();
    try {
      const sessionTurnGeneration = current.session.getTurnGeneration();
      current.emit(event('status', { isRunning: true }, { sessionTurnGeneration }));
      expect(effects.fn('markLocalCapacityTurnInFlight')).toHaveBeenCalledWith('task', undefined, 'test-model', 'codex', false, sessionTurnGeneration);
      current.emit(event('done', {}, { sessionTurnGeneration }));
      expect(effects.fn('settleLocalCapacityTurn')).toHaveBeenCalledWith('task', sessionTurnGeneration);
    } finally { await current.dispose(); }
  });

  it.each(['terminal error', 'silent stop'] as const)('does not finalize a Codex capacity booking at a %s', async boundary => {
    const current = harness(undefined, 'codex');
    const begin = effects.fn('beginLocalCapacityBooking');
    const finish = vi.fn();
    begin.mockReturnValue(finish);
    try {
      const sessionTurnGeneration = current.session.getTurnGeneration();
      const identity = { sessionTurnGeneration };
      current.emit(event('status', { isRunning: true }, identity));
      current.emit(event('status', { isRunning: false }, identity));
      if (boundary === 'terminal error') {
        current.emit(event('error', { message: 'Codex stopped', terminal: true, usage: { segments: [] } }, identity));
      } else {
        current.emit(event('done', { silentStop: true }, identity));
      }
      expect(begin).toHaveBeenCalledExactlyOnceWith('task', false, sessionTurnGeneration);
      expect(finish).toHaveBeenCalledOnce();

      current.emit(event('done', {}, { sessionTurnGeneration, sessionInstanceId: 'previous-instance' }));
      current.emit(event('done'));
      expect(begin).toHaveBeenCalledTimes(1);
      current.emit(event('done', {}, identity));
      expect(begin).toHaveBeenLastCalledWith('task', true, sessionTurnGeneration);
      expect(finish).toHaveBeenCalledTimes(2);
    } finally { await current.dispose(); }
  });

  it.each([false, true])('records a paired terminal once at the first signal (done first: %s)', async doneFirst => {
    const current = harness();
    try {
      current.emit(event('status', { isRunning: true }));
      vi.setSystemTime(10_000);
      current.emit(doneFirst ? event('done') : event('status', { isRunning: false }));
      await microtasks();
      vi.setSystemTime(10_100);
      current.emit(doneFirst ? event('status', { isRunning: false }) : event('done'));
      await vi.advanceTimersByTimeAsync(0);
      expect(current.deps.noteSessionListActivity).toHaveBeenCalledExactlyOnceWith('task', 10_000);
    } finally { await current.dispose(); }
  });

  it.each([false, true])('settles silent-stop activity only after the continuation decision (resume: %s)', async continued => {
    const current = harness();
    current.deps.handleSilentStopTurnEnd.mockImplementation(async () => {
      if (continued) current.deps.sessionListActivityTracker.captureContinuation('task')();
      else current.deps.sessionListActivityTracker.commit('task');
    });
    try {
      current.emit(event('status', { isRunning: true }));
      vi.setSystemTime(20_000);
      current.emit(event('status', { isRunning: false }));
      await microtasks();
      vi.setSystemTime(20_100);
      current.emit(event('done', { silentStop: true }, { source: 'claude-code' }));
      await vi.advanceTimersByTimeAsync(0);
      expect(current.deps.noteSessionListActivity).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_500);
      if (continued) {
        expect(current.deps.noteSessionListActivity).not.toHaveBeenCalled();
        current.emit(event('status', { isRunning: true }));
        current.emit(event('done'));
        expect(current.deps.noteSessionListActivity).toHaveBeenCalledExactlyOnceWith('task', 21_600);
      } else {
        expect(current.deps.noteSessionListActivity).toHaveBeenCalledExactlyOnceWith('task', 20_000);
      }
    } finally { await current.dispose(); }
  });

  it('distinguishes a new generation that terminates without a running status', async () => {
    const current = harness();
    try {
      current.emit(event('done', {}, { sessionTurnGeneration: 1 }));
      current.emit(event('done', {}, { sessionTurnGeneration: 1 }));
      expect(current.deps.noteSessionListActivity).toHaveBeenCalledTimes(1);
      current.emit(event('error', {}, { sessionTurnGeneration: 2 }));
      expect(current.deps.noteSessionListActivity).toHaveBeenCalledTimes(2);
    } finally { await current.dispose(); }
  });

  it('commits a status-only stop once and cancels its fallback when the runtime closes', async () => {
    const current = harness();
    try {
      current.emit(event('status', { isRunning: true }));
      vi.setSystemTime(30_000);
      current.emit(event('status', { isRunning: false }));
      await vi.advanceTimersByTimeAsync(0);
      current.emit(event('status', { isRunning: false }));
      expect(current.deps.noteSessionListActivity).toHaveBeenCalledExactlyOnceWith('task', 30_000);
      current.emit(event('status', { isRunning: true }));
      current.emit(event('status', { isRunning: false }));
      await current.dispose();
      await vi.advanceTimersByTimeAsync(0);
      expect(current.deps.noteSessionListActivity).toHaveBeenCalledTimes(1);
    } finally { await current.dispose(); }
  });

  it('ignores idle status without a turn and an interrupted turn reserved for automatic continuation', async () => {
    const current = harness();
    try {
      current.emit(event('status', { isRunning: false }));
      expect(current.deps.noteSessionListActivity).not.toHaveBeenCalled();
      current.emit(event('status', { isRunning: true }));
      current.deps.agentInputCoordinatorHolder.isAutoResumePending.mockReturnValue(true);
      current.emit(event('status', { isRunning: false }));
      current.emit(event('done'));
      await microtasks();
      expect(current.deps.noteSessionListActivity).not.toHaveBeenCalled();
    } finally { await current.dispose(); }
  });
  it.each(['done', 'error', 'status'] as const)('records the %s handoff but not intermediate goal turns or background work', async terminal => {
    const current = harness();
    try {
      current.emit(event('status', { isRunning: true }));
      expect(current.deps.noteSessionListActivity).not.toHaveBeenCalled();
      current.emit(event(terminal, terminal === 'status' ? { isRunning: false } : {}));
      await microtasks();
      await vi.advanceTimersByTimeAsync(0);
      expect(current.deps.noteSessionListActivity).toHaveBeenCalledWith('task', expect.any(Number));
      current.deps.noteSessionListActivity.mockClear();
      current.emit(event('status', { isRunning: true }, { turnOrigin: { kind: 'goal' } }));
      current.emit(event(terminal, terminal === 'status' ? { isRunning: false } : {}, { turnOrigin: { kind: 'goal' } }));
      await microtasks();
      expect(current.deps.noteSessionListActivity).not.toHaveBeenCalled();
      current.emit(event('compact_boundary'));
      current.emit(event(terminal, terminal === 'status' ? { isRunning: false } : {}, { turnScope: 'background' }));
      await microtasks();
      expect(current.deps.noteSessionListActivity).not.toHaveBeenCalled();
    } finally { await current.dispose(); }
  });
  it.each(['silent', 'notify'] as const)('expires a goal turn’s explicit %s override without advancing list activity', async mode => {
    const turnNotificationRegistry = createTurnNotificationRegistry({ isProjectKeyMuted: () => mode === 'notify' });
    const current = harness();
    Object.assign(current.deps, { turnNotificationRegistry });
    const first = { turnOrigin: { kind: 'goal' as const }, sessionTurnGeneration: 1 };
    const second = { ...first, sessionTurnGeneration: 2 };
    try {
      current.emit(event('status', { isRunning: true }, first));
      turnNotificationRegistry.bindProjectKey('task', 'local:/repo');
      turnNotificationRegistry.setMode('task', mode);
      current.emit(event('done', {}, { ...first, turnScope: 'background' }));
      current.emit(event('done', {}, { ...first, turnContinuationId: 0 }));
      current.deps.agentInputCoordinatorHolder.isAutoResumePending.mockReturnValue(true);
      current.emit(event('done', {}, first));
      expect(turnNotificationRegistry.getActiveRecord('task')?.explicitOverride).toBe(mode);

      current.deps.agentInputCoordinatorHolder.isAutoResumePending.mockReturnValue(false);
      current.emit(event('done', {}, first));
      expect(turnNotificationRegistry.getActiveRecord('task')).toBeUndefined();
      turnNotificationRegistry.bindProjectKey('task', 'local:/repo');
      current.emit(event('status', { isRunning: true }, second));
      expect(turnNotificationRegistry.isSilenced('task')).toBe(mode === 'notify');
      current.emit(event('done', {}, second));
      await vi.advanceTimersByTimeAsync(0);
      expect(current.deps.noteSessionListActivity).not.toHaveBeenCalled();
    } finally { await current.dispose(); }
  });

  it.each([false, true])('skips list activity for silenced scheduler turns (doneFirst: %s), but records notified and failed turns', async doneFirst => {
    const silencedRuns = new Set<string>(['run-silent']);
    setSilencedRunProbe(runId => silencedRuns.has(runId));
    const current = harness();
    try {
      const silentOrigin = { kind: 'scheduler' as const, scheduleId: 'sch-1', scheduleName: 'PR #1', runId: 'run-silent' };
      current.emit(event('status', { isRunning: true }, { turnOrigin: silentOrigin, sessionTurnGeneration: 1 }));
      vi.setSystemTime(10_000);
      current.emit(doneFirst
        ? event('done', {}, { turnOrigin: silentOrigin, sessionTurnGeneration: 1 })
        : event('status', { isRunning: false }, { turnOrigin: silentOrigin, sessionTurnGeneration: 1 }));
      await microtasks();
      current.emit(doneFirst
        ? event('status', { isRunning: false }, { turnOrigin: silentOrigin, sessionTurnGeneration: 1 })
        : event('done', {}, { turnOrigin: silentOrigin, sessionTurnGeneration: 1 }));
      await vi.advanceTimersByTimeAsync(0);
      expect(current.deps.noteSessionListActivity).not.toHaveBeenCalled();

      const lateSilentOrigin = { kind: 'scheduler' as const, scheduleId: 'sch-1', scheduleName: 'PR #1', runId: 'run-late-silent' };
      current.emit(event('status', { isRunning: true }, { turnOrigin: lateSilentOrigin, sessionTurnGeneration: 2 }));
      current.emit(event('status', { isRunning: false }, { turnOrigin: lateSilentOrigin, sessionTurnGeneration: 2 }));
      silencedRuns.add('run-late-silent');
      current.emit(event('done', {}, { turnOrigin: lateSilentOrigin, sessionTurnGeneration: 2 }));
      await vi.advanceTimersByTimeAsync(0);
      expect(current.deps.noteSessionListActivity).not.toHaveBeenCalled();

      const notifyOrigin = { kind: 'scheduler' as const, scheduleId: 'sch-1', scheduleName: 'PR #1', runId: 'run-notify' };
      current.emit(event('status', { isRunning: true }, { turnOrigin: notifyOrigin, sessionTurnGeneration: 3 }));
      vi.setSystemTime(20_000);
      current.emit(event('done', {}, { turnOrigin: notifyOrigin, sessionTurnGeneration: 3 }));
      expect(current.deps.noteSessionListActivity).toHaveBeenCalledExactlyOnceWith('task', 20_000);
      current.deps.noteSessionListActivity.mockClear();

      current.emit(event('status', { isRunning: true }, { turnOrigin: silentOrigin, sessionTurnGeneration: 4 }));
      vi.setSystemTime(30_000);
      current.emit(event('error', { message: 'boom', isTerminal: true }, { turnOrigin: silentOrigin, sessionTurnGeneration: 4 }));
      expect(current.deps.noteSessionListActivity).toHaveBeenCalledExactlyOnceWith('task', 30_000);
    } finally {
      setSilencedRunProbe(null);
      await current.dispose();
    }
  });
  it.each([
    { name: 'an explicitly silenced turn', mode: 'silent' as const, muted: false, held: false, end: event('done'), stamped: true },
    { name: 'a turn in a muted project', mode: undefined, muted: true, held: false, end: event('done'), stamped: false },
    { name: 'a turn that switched back to notify', mode: 'notify' as const, muted: false, held: false, end: event('done'), stamped: false },
    { name: 'a silenced turn that failed', mode: 'silent' as const, muted: false, held: false,
      end: event('error', { message: 'boom', isTerminal: true }), stamped: false },
    { name: 'a silenced turn waiting to resume', mode: 'silent' as const, muted: false, held: true, end: event('done'), stamped: false },
  ])('records silence on every trigger of $name: $stamped', async ({ mode, muted, held, end, stamped }) => {
    const turnNotificationRegistry = createTurnNotificationRegistry({ isProjectKeyMuted: () => muted });
    const current = harness();
    Object.assign(current.deps, { turnNotificationRegistry });
    current.deps.agentInputCoordinatorHolder.getActiveInputClientId.mockReturnValue('letter');
    current.deps.agentInputCoordinatorHolder.getActiveInputClientIds.mockReturnValue(['letter', 'steered-letter']);
    current.deps.agentInputCoordinatorHolder.isAutoResumePending.mockReturnValue(held);
    const mark = effects.fn('markTurnTriggersSilenced');
    mark.mockClear();
    try {
      turnNotificationRegistry.bindProjectKey('task', 'local:/repo');
      current.emit(event('status', { isRunning: true }, { sessionTurnGeneration: 1 }));
      if (mode) turnNotificationRegistry.setMode('task', mode);
      current.emit({ ...end, sessionTurnGeneration: 1 });
      await vi.advanceTimersByTimeAsync(0);
      expect(mark.mock.calls.map(([id, ids]) => [id, [...new Set(ids as string[])]]))
        .toEqual(stamped ? [['task', ['letter', 'steered-letter']]] : []);
    } finally { await current.dispose(); }
  });
  it('applies unified turnNotificationRegistry silence, quiet archive, notify override, and error fail-safe', async () => {
    const turnNotificationRegistry = createTurnNotificationRegistry(() => 'silent-tok');
    const onQuietSilentTurnArchive = vi.fn();
    const onPresetSilentTurnNotified = vi.fn();
    const onSilentTurnSettled = vi.fn();
    const recordTurnInboxPolicy = vi.fn();
    const current = harness();
    Object.assign(current.deps, {
      turnNotificationRegistry,
      onQuietSilentTurnArchive,
      onPresetSilentTurnNotified,
      onSilentTurnSettled,
      recordTurnInboxPolicy,
    });
    current.deps.redactEventForRenderer.mockImplementation(value => value);
    try {
      turnNotificationRegistry.beginTurn('task', {
        mode: 'silent',
        presetSilent: true,
        quietArchive: { startedAtMs: 5_000, createdForSilentDispatch: true },
      });
      current.emit(event('status', { isRunning: true }, { sessionTurnGeneration: 1 }));
      vi.setSystemTime(10_000);
      const quietDone = event('done', { result: 'all clear' }, {
        sessionTurnGeneration: 1,
        turnOrigin: { kind: 'scheduler', scheduleId: 'quiet-schedule', runId: 'quiet-run' },
      });
      current.emit(quietDone);
      expect(turnNotificationRegistry.getActiveRecord('task')).toBeUndefined();
      expect(isSilencedTurnEvent('task', quietDone)).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(current.deps.noteSessionListActivity).not.toHaveBeenCalled();
      expect(current.deps.broadcastToAllWindows).toHaveBeenCalledWith('maker:event', expect.objectContaining({
        event: expect.objectContaining({
          type: 'done',
          agentMeta: expect.objectContaining({ silentCompletion: true, quietArchivePending: true }),
        }),
      }));
      expect(onQuietSilentTurnArchive).toHaveBeenCalledExactlyOnceWith(
        'task',
        { startedAtMs: 5_000, createdForSilentDispatch: true },
        'silent-tok',
        'quiet-run',
        undefined,
      );
      expect(onPresetSilentTurnNotified).not.toHaveBeenCalled();
      expect(recordTurnInboxPolicy).toHaveBeenCalledExactlyOnceWith('task', 'silent');

      recordTurnInboxPolicy.mockClear();
      onQuietSilentTurnArchive.mockClear();
      current.deps.broadcastToAllWindows.mockClear();
      turnNotificationRegistry.beginTurn('task', {
        mode: 'silent',
        presetSilent: true,
        quietArchive: { startedAtMs: 15_000, createdForSilentDispatch: true },
      });
      current.emit(event('status', { isRunning: true }, { sessionTurnGeneration: 2 }));
      turnNotificationRegistry.setMode('task', 'notify');
      vi.setSystemTime(20_000);
      current.emit(event('done', { result: 'needs attention' }, { sessionTurnGeneration: 2 }));
      await vi.advanceTimersByTimeAsync(0);
      expect(current.deps.noteSessionListActivity).toHaveBeenCalledExactlyOnceWith('task', 20_000);
      expect(onQuietSilentTurnArchive).not.toHaveBeenCalled();
      expect(onPresetSilentTurnNotified).toHaveBeenCalledExactlyOnceWith('task');
      expect(onSilentTurnSettled).toHaveBeenCalledWith('task', 'silent-tok');
      expect(recordTurnInboxPolicy).toHaveBeenCalledExactlyOnceWith('task', 'notify');

      recordTurnInboxPolicy.mockClear();
      current.deps.noteSessionListActivity.mockClear();
      onPresetSilentTurnNotified.mockClear();
      turnNotificationRegistry.beginTurn('task', {
        mode: 'silent',
        presetSilent: true,
        quietArchive: { startedAtMs: 25_000, createdForSilentDispatch: true },
      });
      current.emit(event('status', { isRunning: true }, { sessionTurnGeneration: 3 }));
      vi.setSystemTime(30_000);
      current.emit(event('error', { message: 'boom', isTerminal: true }, { sessionTurnGeneration: 3 }));
      await vi.advanceTimersByTimeAsync(0);
      expect(current.deps.noteSessionListActivity).toHaveBeenCalledExactlyOnceWith('task', 30_000);
      expect(onQuietSilentTurnArchive).not.toHaveBeenCalled();
      expect(onPresetSilentTurnNotified).toHaveBeenCalledExactlyOnceWith('task');
      expect(recordTurnInboxPolicy).toHaveBeenCalledExactlyOnceWith('task', null);

      recordTurnInboxPolicy.mockClear();
      current.deps.noteSessionListActivity.mockClear();
      onPresetSilentTurnNotified.mockClear();
      current.deps.broadcastToAllWindows.mockClear();
      effects.fn('markAssistantTurnFailed').mockClear();
      effects.fn('markAssistantTurnCompleted').mockClear();
      effects.fn('consumeLastTopLevelAssistantPersistId').mockReturnValueOnce('blocked-assistant-msg');
      turnNotificationRegistry.beginTurn('task', {
        mode: 'silent',
        presetSilent: true,
        quietArchive: { startedAtMs: 35_000, createdForSilentDispatch: true },
      });
      current.emit(event('status', { isRunning: true }, { sessionTurnGeneration: 4 }));
      vi.setSystemTime(40_000);
      const autoBlockedDone = event('done', {
        type: 'acp/prompt_end',
        status: 'completed',
        stopReason: 'end_turn',
        is_error: true,
        reason: 'MCP_APPROVAL_AUTO_BLOCKED',
        result: 'Cindy Auto-review blocked a tool call. No user rejection was received. Open the failed tool call in Cindy for the reason; the agent did not receive the reason.',
      }, { sessionTurnGeneration: 4 });
      current.emit(autoBlockedDone);
      expect(isSilencedTurnEvent('task', autoBlockedDone)).toBe(false);
      await vi.advanceTimersByTimeAsync(0);
      expect(current.deps.noteSessionListActivity).toHaveBeenCalledExactlyOnceWith('task', 40_000);
      expect(onQuietSilentTurnArchive).not.toHaveBeenCalled();
      expect(onPresetSilentTurnNotified).toHaveBeenCalledExactlyOnceWith('task');
      expect(recordTurnInboxPolicy).toHaveBeenCalledExactlyOnceWith('task', null);
      expect(effects.fn('markAssistantTurnFailed')).toHaveBeenCalledWith('task', 'blocked-assistant-msg');
      expect(effects.fn('markAssistantTurnCompleted')).not.toHaveBeenCalled();
      const doneBroadcast = current.deps.broadcastToAllWindows.mock.calls.find(
        ([channel, payload]) => channel === 'maker:event' && (payload as { event?: { type?: string } }).event?.type === 'done',
      );
      expect((doneBroadcast?.[1] as { event?: { agentMeta?: Record<string, unknown> } } | undefined)?.event?.agentMeta?.silentCompletion).toBeUndefined();
      expect((doneBroadcast?.[1] as { event?: { agentMeta?: Record<string, unknown> } } | undefined)?.event?.agentMeta?.quietArchivePending).toBeUndefined();
    } finally {
      await current.dispose();
    }
  });
  it.each(['success', 'error', 'temporary', 'notify'] as const)('records idle activity only for successful silent handoffs to existing tasks (%s)', async scenario => {
    const current = harness();
    const registry = createTurnNotificationRegistry();
    Object.assign(current.deps, { turnNotificationRegistry: registry });
    Object.assign(current.deps.agentInputCoordinatorHolder, {
      getActiveTurnDeliveredInputs: () => ({ inputs: [{ clientId: 'handoff', delivery: 'turn', sourceKind: 'session' }] }),
    });
    current.deps.redactEventForRenderer.mockImplementation(value => value);
    const silent = scenario !== 'notify';
    registry.beginTurn('task', {
      mode: silent ? 'silent' : 'notify',
      presetSilent: silent,
      ...(scenario === 'temporary' ? { quietArchive: { startedAtMs: 5_000, createdForSilentDispatch: true } } : {}),
    });
    try {
      current.emit(event('status', { isRunning: true }, { sessionTurnGeneration: 1 }));
      vi.setSystemTime(10_000);
      current.emit(scenario === 'error'
        ? event('error', { message: 'failed', isTerminal: true }, { sessionTurnGeneration: 1 })
        : event('done', { result: 'finished' }, { sessionTurnGeneration: 1 }));
      const mark = effects.fn('markSilentHandoffCompleted');
      if (scenario === 'success') {
        expect(mark).toHaveBeenCalledExactlyOnceWith('task', 'handoff', 10_000);
        ordered('markSilentHandoffCompleted', 'turn-drain');
        expect(current.deps.noteSessionListActivity).not.toHaveBeenCalled();
      } else {
        expect(mark).not.toHaveBeenCalled();
      }
    } finally {
      await current.dispose();
    }
  });

  it('delivers coordination progress and final text through the ordinary message pipeline', async () => {
    const h = harness();
    h.deps.redactEventForRenderer.mockImplementation(value => value);
    h.deps.agentInputCoordinatorHolder.isActiveTaskCoordination.mockReturnValue(true);
    h.deps.agentInputCoordinatorHolder.getActiveInputClientId.mockReturnValue('coordination');
    try {
      h.emit(event('text', { text: 'The new machines are running; checking the test results.', isFinal: false },
        { agentMeta: { assistantPhase: 'commentary' } }));
      expect(effects.fn('onAssistantTextEvent')).toHaveBeenCalledWith('task',
        expect.objectContaining({ text: 'The new machines are running; checking the test results.' }),
        expect.objectContaining({ botPrivateReply: false, assistantPhase: 'commentary' }), undefined);
      expect(h.deps.broadcastToAllWindows).toHaveBeenCalledWith('maker:event', expect.objectContaining({
        event: expect.objectContaining({ type: 'text', data: expect.objectContaining({
          text: 'The new machines are running; checking the test results.',
        }) }),
      }));
      h.emit(event('text', { text: 'Progress notice' }, { standaloneText: true }));
      expect(effects.fn('onStandaloneTextEvent')).toHaveBeenCalledWith('task', 'Progress notice', { botPrivateReply: false });
      h.emit(event('thinking', { text: 'Check the test results' }));
      expect(effects.fn('onThinkingEvent')).toHaveBeenCalledOnce();
      h.emit(event('tool_use', { id: 'tool', name: 'read', input: {} }));
      expect(effects.fn('onToolUseEvent')).toHaveBeenCalledOnce();
      h.deps.agentInputCoordinatorHolder.onTurnEvent.mockImplementation(() => {
        h.deps.agentInputCoordinatorHolder.isActiveTaskCoordination.mockReturnValue(false);
      });
      h.emit(event('done', { result: 'The tests passed.', finalText: 'The tests passed.' }));
      expect(h.deps.broadcastToAllWindows).toHaveBeenCalledWith('maker:event', expect.objectContaining({
        event: expect.objectContaining({ type: 'done', data: expect.objectContaining({ result: 'The tests passed.', finalText: 'The tests passed.' }),
          agentMeta: expect.objectContaining({ botPrivateReply: false, botTaskCoordination: true }) }),
      }));
      expect(h.deps.agentInputCoordinatorHolder.onTurnEvent).toHaveBeenCalled();
      const persisted = effects.fn('onAssistantTextEvent').mock.calls.length;
      h.deps.agentInputCoordinatorHolder.getActiveInputClientId.mockReturnValue('bot-delegation-completion:result');
      h.emit(event('text', { text: 'User requested final result', isFinal: true }));
      expect(effects.fn('onAssistantTextEvent')).toHaveBeenCalledTimes(persisted + 1);
    } finally { await h.dispose(); }
  });

  it('keeps terminal failures and runtime recovery notices visible during coordination', async () => {
    const h = harness();
    h.deps.redactEventForRenderer.mockImplementation(value => value);
    h.deps.agentInputCoordinatorHolder.isActiveTaskCoordination.mockReturnValue(true);
    h.deps.agentInputCoordinatorHolder.getActiveInputClientId.mockReturnValue('coordination');
    try {
      h.emit(event('error', { message: 'User action required' }));
      expect(h.deps.broadcastToAllWindows).toHaveBeenCalledWith('maker:event', expect.objectContaining({
        event: expect.objectContaining({ type: 'error', data: expect.objectContaining({ message: 'User action required' }) }),
      }));
      h.emit(event('text', { text: 'Recovery requires attention' }, { runtimeRecovery: true }));
      expect(effects.fn('onAssistantTextEvent')).toHaveBeenCalledOnce();
    } finally { await h.dispose(); }
  });

  it('hands the coordinator the terminal error message and only bounded structured signals', async () => {
    const h = harness();
    h.deps.redactEventForRenderer.mockImplementation(value => value);
    try {
      h.emit(event('error', {
        message: 'Upstream stream ended',
        sdkError: 'stream_closed',
        reason: 'upstream',
        errorStatus: 529,
        toolLoop: {
          kind: 'pingpong',
          count: 4,
          detail: 'provider text',
          invalidArgs: {
            toolName: 'mcp:cindy_helper:call_tool',
            errorCode: 'INVALID_ARGS',
            missing: ['args'],
            hint: 'forged detail',
          },
        },
        outputLimit: { outputTokens: 64, reasoningTokens: 65 },
        usageLimit: true,
        usageResetAt: 1_800_000_000_000,
        codexErrorInfo: 'usageLimitExceeded',
        extra: 'dropped',
      }));
      h.emit(event('error', { message: 'Second failure', usageResetAt: Number.POSITIVE_INFINITY, toolLoop: { kind: 'other', count: 1 } }));
      const calls = h.deps.agentInputCoordinatorHolder.onTurnEvent.mock.calls.filter(call => call[1] === 'error');
      expect(calls.map(call => call.slice(0, 4))).toEqual([
        ['task', 'error', 'Upstream stream ended', {
          sdkError: 'stream_closed',
          reason: 'upstream',
          errorStatus: 529,
          toolLoop: {
            kind: 'pingpong',
            count: 4,
            invalidArgs: {
              toolName: 'mcp:cindy_helper:call_tool',
              errorCode: 'INVALID_ARGS',
              missing: ['args'],
            },
          },
          outputLimit: { outputTokens: 64 },
          usageLimit: true,
          usageResetAt: 1_800_000_000_000,
          codexErrorInfo: 'usageLimitExceeded',
        }],
        ['task', 'error', 'Second failure', {}],
      ]);
    } finally { await h.dispose(); }
  });

  it('forwards session providerId and recoverable context only for progressed or resumed sessions', async () => {
    const AGY_PROVIDER = 'acp-plugin:_root__cindy-antigravity-acp:agy';
    const h = harness();
    h.deps.redactEventForRenderer.mockImplementation(value => value);
    effects.fn('getSessionProvider').mockReturnValue(AGY_PROVIDER);
    try {
      h.deps.interruptedTurnAutoResumeGuard.hasObservedProgress = vi.fn(() => false);
      h.emit(event('error', {
        message: 'ACP session/prompt failed (-32603): NOT_FOUND (code 404): Requested entity was not found.',
        reason: 'acp-request-failed',
      }));

      h.deps.interruptedTurnAutoResumeGuard.hasObservedProgress = vi.fn(() => true);
      h.emit(event('error', {
        message: 'ACP session/prompt failed (-32603): NOT_FOUND (code 404): Requested entity was not found.',
        reason: 'acp-request-failed',
      }));

      h.deps.interruptedTurnAutoResumeGuard.hasObservedProgress = vi.fn(() => false);
      Object.defineProperty(h.session, 'resumedFromNativeSession', { value: true, configurable: true });
      h.emit(event('error', {
        message: 'ACP session/prompt failed (-32603): NOT_FOUND (code 404): Requested entity was not found.',
        reason: 'acp-request-failed',
      }));

      const signalsList = h.deps.agentInputCoordinatorHolder.onTurnEvent.mock.calls
        .filter(call => call[1] === 'error')
        .map(call => call[3]);
      expect(signalsList).toEqual([
        { reason: 'acp-request-failed', providerId: AGY_PROVIDER, hasRecoverableSessionContext: false },
        { reason: 'acp-request-failed', providerId: AGY_PROVIDER, hasRecoverableSessionContext: true },
        { reason: 'acp-request-failed', providerId: AGY_PROVIDER, hasRecoverableSessionContext: true },
      ]);
    } finally {
      await h.dispose();
    }
  });

  it('keeps progress but suppresses a split group sentinel before persistence, broadcast and attention', async () => {
    const h = harness();
    const close = beginScheduledGroupOutput('check', 'group-run');
    h.deps.redactEventForRenderer.mockImplementation(value => value);
    const turnOrigin = { kind: 'scheduler' as const, scheduleId: 'check', scheduleName: 'Check', runId: 'group-run' };
    try {
      h.emit(event('text', { text: 'CI passed', phase: 'commentary', isFinal: true }, { turnOrigin }));
      for (const text of [' NO', '_RE', 'PLY']) h.emit(event('text', { text }, { turnOrigin }));
      h.emit(event('text', { text: 'NO_REPLY', isFinal: true, isFullText: true }, { turnOrigin }));
      const done = event('done', { result: 'NO_REPLY', raw: { status: 'completed' } }, { turnOrigin });
      h.emit(done);
      expect(effects.fn('onAssistantTextEvent')).toHaveBeenCalledOnce();
      const delivered = h.deps.broadcastToAllWindows.mock.calls.flatMap(([channel, payload]) =>
        channel === 'maker:event' ? [(payload as { event: AgentEvent }).event] : []);
      expect(delivered.filter(item => item.type === 'text').map(item => item.data)).toEqual([
        expect.objectContaining({ text: 'CI passed' }),
      ]);
      expect(delivered.find(item => item.type === 'done')).toMatchObject({
        data: { result: '', finalText: '' }, agentMeta: { silentCompletion: true },
      });
      expect(done.data).toMatchObject({ result: 'NO_REPLY' });
    } finally { close(); await h.dispose(); }
  });

  it('suppresses scheduled content before persistence and delivery while preserving unrelated replies', async () => {
    const h = harness();
    const close = beginQuietScheduledOutput('check', 'check-run');
    const origin = { kind: 'scheduler' as const, scheduleId: 'check', scheduleName: 'Check', runId: 'check-run' };
    try {
      h.emit(event('text', { text: 'I will check now', isFinal: false }, { turnOrigin: origin }));
      h.emit(event('text', { text: 'No changes', isFinal: true }, { turnOrigin: origin }));
      h.emit(event('text', { text: 'Standalone progress' }, { turnOrigin: origin, standaloneText: true }));
      h.emit(event('tool_use', { id: 'tool', name: 'check', input: {} }, { turnOrigin: origin }));
      expect(effects.fn('onAssistantTextEvent')).not.toHaveBeenCalled();
      expect(effects.fn('onStandaloneTextEvent')).not.toHaveBeenCalled();
      expect(h.deps.broadcastToAllWindows).not.toHaveBeenCalled();
      h.emit(event('text', { text: 'Interactive reply', isFinal: true }));
      expect(effects.fn('onAssistantTextEvent')).toHaveBeenCalledOnce();
      expect(h.deps.broadcastToAllWindows).toHaveBeenCalled();
    } finally { close(); await h.dispose(); }
  });

  it('shows the accepted owner reply during a quiet run without changing scheduler attribution', async () => {
    const h = harness();
    const close = beginQuietScheduledOutput('check', 'owner-steer-run');
    const origin = { kind: 'scheduler' as const, scheduleId: 'check', scheduleName: 'Check', runId: 'owner-steer-run' };
    const ownerAuthored = vi.fn(() => false);
    Object.assign(h.deps.agentInputCoordinatorHolder, { isActiveInputOwnerAuthored: ownerAuthored });
    try {
      h.emit(event('text', { text: 'Background preamble' }, { turnOrigin: origin }));
      expect(effects.fn('onAssistantTextEvent')).not.toHaveBeenCalled();
      ownerAuthored.mockReturnValue(true);
      h.emit(event('text', { text: 'Here is the progress', isFinal: true }, { turnOrigin: origin }));
      expect(effects.fn('onAssistantTextEvent')).toHaveBeenCalledOnce();
      expect(JSON.stringify(h.deps.broadcastToAllWindows.mock.calls)).toContain('owner-steer-run');
      expect(origin.kind).toBe('scheduler');
    } finally { close(); await h.dispose(); }
  });

  it('keeps redacted terminal fields redacted for quiet scheduler output', async () => {
    const h = harness();
    const close = beginQuietScheduledOutput('check', 'redaction-run');
    const origin = { kind: 'scheduler' as const, scheduleId: 'check', scheduleName: 'Check', runId: 'redaction-run' };
    h.deps.redactEventForRenderer.mockImplementation(value => ({ ...value, data: { result: 'redacted result', metadata: 'safe' } }));
    try {
      h.emit(event('done', { result: 'No changes', metadata: 'private diagnostic' }, { turnOrigin: origin }));
      expect(JSON.stringify(h.deps.broadcastToAllWindows.mock.calls)).not.toContain('private diagnostic');
      expect(JSON.stringify(h.deps.broadcastToAllWindows.mock.calls)).not.toContain('redacted result');
      expect(JSON.stringify(h.deps.broadcastToAllWindows.mock.calls)).toContain('safe');
    } finally { close(); await h.dispose(); }
  });

  it.each([
    ["en", "CINDY_EXPECTED_HELPER_UNAVAILABLE", "cindy_helper is enabled but unavailable in this session. Session result reporting may be unavailable."],
    ["en", "CINDY_EXPECTED_HELPER_UNVERIFIED", "Could not verify cindy_helper for this session. Session result reporting may be unavailable."],
    ["zh-CN", "CINDY_EXPECTED_HELPER_UNAVAILABLE", "此任务已启用 cindy_helper，但目前不可用，任务结果可能无法回传。"],
    ["zh-CN", "CINDY_EXPECTED_HELPER_UNVERIFIED", "未能核实此任务的 cindy_helper 是否可用，任务结果可能无法回传。"],
    ["zh-TW", "CINDY_EXPECTED_HELPER_UNAVAILABLE", "此任務已啟用 cindy_helper，但目前無法使用，任務結果可能無法回傳。"],
    ["zh-TW", "CINDY_EXPECTED_HELPER_UNVERIFIED", "未能確認此任務的 cindy_helper 是否可用，任務結果可能無法回傳。"],
    ["ja", "CINDY_EXPECTED_HELPER_UNAVAILABLE", "このタスクでは cindy_helper が有効ですが、利用できません。タスクの結果を報告できない可能性があります。"],
    ["ja", "CINDY_EXPECTED_HELPER_UNVERIFIED", "このタスクの cindy_helper が利用可能か確認できませんでした。タスクの結果を報告できない可能性があります。"],
    ["ko", "CINDY_EXPECTED_HELPER_UNAVAILABLE", "이 작업에서 cindy_helper가 활성화되어 있지만 사용할 수 없습니다. 작업 결과를 보고하지 못할 수 있습니다."],
    ["ko", "CINDY_EXPECTED_HELPER_UNVERIFIED", "이 작업에서 cindy_helper를 사용할 수 있는지 확인하지 못했습니다. 작업 결과를 보고하지 못할 수 있습니다."],
    ["es", "CINDY_EXPECTED_HELPER_UNAVAILABLE", "cindy_helper está habilitado, pero no está disponible en esta tarea. Es posible que no se pueda comunicar el resultado de la tarea."],
    ["es", "CINDY_EXPECTED_HELPER_UNVERIFIED", "No se pudo comprobar si cindy_helper está disponible en esta tarea. Es posible que no se pueda comunicar el resultado de la tarea."],
    ["fr", "CINDY_EXPECTED_HELPER_UNAVAILABLE", "cindy_helper est activé, mais indisponible pour cette tâche. Le résultat de la tâche risque de ne pas pouvoir être transmis."],
    ["fr", "CINDY_EXPECTED_HELPER_UNVERIFIED", "Impossible de vérifier si cindy_helper est disponible pour cette tâche. Le résultat de la tâche risque de ne pas pouvoir être transmis."],
    ["de", "CINDY_EXPECTED_HELPER_UNAVAILABLE", "cindy_helper ist für diese Aufgabe aktiviert, aber nicht verfügbar. Das Aufgabenergebnis kann möglicherweise nicht übermittelt werden."],
    ["de", "CINDY_EXPECTED_HELPER_UNVERIFIED", "Es konnte nicht geprüft werden, ob cindy_helper für diese Aufgabe verfügbar ist. Das Aufgabenergebnis kann möglicherweise nicht übermittelt werden."],
    ["pt-PT", "CINDY_EXPECTED_HELPER_UNAVAILABLE", "cindy_helper está ativado, mas não está disponível nesta tarefa. Pode não ser possível comunicar o resultado da tarefa."],
    ["pt-PT", "CINDY_EXPECTED_HELPER_UNVERIFIED", "Não foi possível verificar se cindy_helper está disponível nesta tarefa. Pode não ser possível comunicar o resultado da tarefa."],
    ["pt-BR", "CINDY_EXPECTED_HELPER_UNAVAILABLE", "cindy_helper está ativado, mas não está disponível nesta tarefa. Talvez não seja possível comunicar o resultado da tarefa."],
    ["pt-BR", "CINDY_EXPECTED_HELPER_UNVERIFIED", "Não foi possível verificar se cindy_helper está disponível nesta tarefa. Talvez não seja possível comunicar o resultado da tarefa."],
    ["zh-Hant-x-lzh", "CINDY_EXPECTED_HELPER_UNAVAILABLE", "此差事已啟用 cindy_helper，然今不可用；差事結果或無法回傳。"],
    ["zh-Hant-x-lzh", "CINDY_EXPECTED_HELPER_UNVERIFIED", "未能核實此差事之 cindy_helper 是否可用；差事結果或無法回傳。"],
    ["zh-Hans-x-lzh", "CINDY_EXPECTED_HELPER_UNAVAILABLE", "此差事已启用 cindy_helper，然今不可用；差事结果或无法回传。"],
    ["zh-Hans-x-lzh", "CINDY_EXPECTED_HELPER_UNVERIFIED", "未能核实此差事之 cindy_helper 是否可用；差事结果或无法回传。"],
  ] as const)('localizes Codex helper diagnostics in %s (%s)', async (locale, code, text) => {
    setMainLocale(locale);
    const h = harness();
    h.deps.redactEventForRenderer.mockImplementation((value: AgentEvent) => value);
    try {
      const errorData = { code, message: 'technical fallback', isTerminal: false };
      const error = event('error', errorData, { source: 'codex' });
      h.emit(error);
      expect(JSON.stringify(h.deps.broadcastToAllWindows.mock.calls)).toContain(text);
      expect(error.data).toEqual(errorData);
      const noticeData = { code, text: 'technical fallback', isFinal: true };
      const notice = event('text', noticeData, { source: 'codex', standaloneText: true });
      h.emit(notice);
      expect(effects.fn('onStandaloneTextEvent')).toHaveBeenCalledExactlyOnceWith('task', text, null);
      expect(effects.fn('onAssistantTextEvent')).not.toHaveBeenCalled();
      expect(effects.fn('markAssistantTurnCompleted')).not.toHaveBeenCalled();
      expect(notice.data).toEqual(noticeData);
      h.emit(event('text', { text: 'Actual reply', isFinal: true }, { source: 'codex' }));
      expect(effects.fn('onAssistantTextEvent')).toHaveBeenCalledWith('task', expect.objectContaining({ text: 'Actual reply' }), null, undefined);
      expect(h.handle.send).not.toHaveBeenCalled();
    } finally { await h.dispose(); }
  });

  it.each([
    ["en", "CINDY_EXPECTED_HELPER_UNAVAILABLE", "cindy_helper is enabled but unavailable in this session. Session result reporting may be unavailable."],
    ["zh-CN", "CINDY_EXPECTED_HELPER_UNAVAILABLE", "此任务已启用 cindy_helper，但目前不可用，任务结果可能无法回传。"],
  ] as const)('localizes Claude Code helper diagnostics in %s (%s)', async (locale, code, text) => {
    setMainLocale(locale);
    const h = harness();
    h.deps.redactEventForRenderer.mockImplementation((value: AgentEvent) => value);
    try {
      const error = event('error', { code, message: 'technical fallback', isTerminal: false }, { source: 'claude-code' });
      h.emit(error);
      expect(JSON.stringify(h.deps.broadcastToAllWindows.mock.calls)).toContain(text);
      const notice = event('text', { code, text: 'technical fallback', isFinal: true }, { source: 'claude-code', standaloneText: true });
      h.emit(notice);
      expect(effects.fn('onStandaloneTextEvent')).toHaveBeenCalledExactlyOnceWith('task', text, null);
    } finally { await h.dispose(); }
  });

  it.each([
    { source: 'codex' as const, standalone: false },
    { source: 'pi' as const, standalone: true },
  ])('does not reinterpret model prose or another harness notice ($source, $standalone)', async ({ source, standalone }) => {
    setMainLocale('zh-CN');
    const h = harness();
    h.deps.redactEventForRenderer.mockImplementation((value: AgentEvent) => value);
    try {
      const data = { code: 'CINDY_EXPECTED_HELPER_UNAVAILABLE', text: 'Original prose', isFinal: true };
      h.emit(event('text', data, { source, ...(standalone ? { standaloneText: true as const } : {}) }));
      if (standalone) expect(effects.fn('onStandaloneTextEvent')).toHaveBeenCalledWith('task', 'Original prose', null);
      else expect(effects.fn('onAssistantTextEvent')).toHaveBeenCalledWith('task', data, null, undefined);
    } finally { await h.dispose(); }
  });

  it('delivers Pi notices as durable rows without entering model streaming or turn bookkeeping', async () => {
    const h = harness();
    h.deps.redactEventForRenderer.mockImplementation((value) => value);
    try {
      h.emit(event('text', { text: 'Plan mode enabled.', isFinal: true }, {
        source: 'pi', standaloneText: true, turnScope: 'background',
      }));
      await microtasks();
      expect(effects.fn('onStandaloneTextEvent')).toHaveBeenCalledWith('task', 'Plan mode enabled.', null);
      expect(effects.fn('onAssistantTextEvent')).not.toHaveBeenCalled();
      expect(effects.fn('flushAssistantBlock')).not.toHaveBeenCalled();
      expect(effects.fn('noteTurnStarted')).not.toHaveBeenCalled();
      expect(effects.fn('markAssistantTurnCompleted')).not.toHaveBeenCalled();
      expect(h.deps.broadcastToAllWindows).not.toHaveBeenCalled();
      expect(h.deps.orcaTeamServiceForEvents?.captureWorkerText).not.toHaveBeenCalled();
      h.emit(event('text', { text: 'Actual reply', isFinal: true, isFullText: true }, { source: 'pi' }));
      expect(effects.fn('onAssistantTextEvent')).toHaveBeenCalledOnce();
      expect(h.deps.broadcastToAllWindows).toHaveBeenCalled();
    } finally {
      await h.dispose();
    }
  });

  it('drops a pre-clear Pi notice on delayed delivery while accepting a new notice', async () => {
    const h = harness();
    h.deps.redactEventForRenderer.mockImplementation((value) => value);
    try {
      effects.fn('backgroundTurnPredatesSessionClear').mockReturnValueOnce(true);
      h.emit(event('text', { text: 'Old plan notice', isFinal: true }, {
        source: 'pi', standaloneText: true, turnScope: 'background', backgroundTurnStartedAt: 1000,
      }));
      expect(effects.fn('backgroundTurnPredatesSessionClear')).toHaveBeenCalledWith('task', 1000);
      expect(effects.fn('onStandaloneTextEvent')).not.toHaveBeenCalled();
      expect(h.deps.broadcastToAllWindows).not.toHaveBeenCalled();
      effects.fn('backgroundTurnPredatesSessionClear').mockReturnValueOnce(false);
      h.emit(event('text', { text: 'New plan notice', isFinal: true }, {
        source: 'pi', standaloneText: true, turnScope: 'background', backgroundTurnStartedAt: 3000,
      }));
      expect(effects.fn('onStandaloneTextEvent')).toHaveBeenCalledExactlyOnceWith('task', 'New plan notice', null);
      expect(effects.fn('onAssistantTextEvent')).not.toHaveBeenCalled();
    } finally {
      await h.dispose();
    }
  });

  it('keeps independent model notices private after a peer message', async () => {
    const h = harness();
    h.deps.redactEventForRenderer.mockImplementation((value) => value);
    h.deps.agentInputCoordinatorHolder.getActiveInputClientId.mockReturnValue('bot-dm:private-input');
    h.emit(event('text', { text: 'Extension result', isFinal: true }, {
      source: 'pi', standaloneText: true, turnScope: 'background',
    }));
    expect(effects.fn('onStandaloneTextEvent')).toHaveBeenCalledWith('task', 'Extension result', { botPrivateReply: true });
    await h.dispose();
  });

  it.each([
    [{ status: 'completed', result: '完成' }, 1],
    [{ status: 'completed', result: '   ' }, 0],
    [{ status: 'completed', result: 'partial', silentStop: true }, 0],
    [{ status: 'failed', result: 'partial' }, 0],
    [{ status: 'cancelled', result: 'partial' }, 0],
  ] as const)('resets the silent-stop breaker only for a completed visible reply: %j', async (data, calls) => {
    const h = harness();
    h.emit(event('status', { isRunning: true }));
    h.emit(event('tool_use', { name: 'tool' }));
    expect(h.deps.silentStopAutoResumeGuard.noteProgress).not.toHaveBeenCalled();
    h.emit(event('done', data, { source: 'pi' }));
    expect(h.deps.silentStopAutoResumeGuard.noteProgress).toHaveBeenCalledTimes(calls);
    await h.dispose();
  });

  it.each(['completed', 'failed', 'cancelled', 'interrupted'])(
    'runs the upstream-merge follow-up only for a successful product boundary: %s', async (status) => {
      const h = harness();
      effects.fn('consumeLastTopLevelAssistantPersistId').mockReturnValueOnce('completed-reply');
      h.emit(event('status', { isRunning: true }));
      h.emit(event('done', { status }));
      await microtasks();
      expect(effects.fn('reviewTeammateLearning')).not.toHaveBeenCalled();
      expect(h.deps.onSuccessfulProductTurn).toHaveBeenCalledTimes(status === 'completed' ? 1 : 0);
      expect(h.deps.onUnsuccessfulProductTurn).toHaveBeenCalledTimes(status === 'completed' ? 0 : 1);
      await h.dispose();
    },
  );
  it.each(['completed', 'failed', 'cancelled', 'interrupted'])(
    'preserves the plugin terminal %s before generic failure bookkeeping', async status => {
      const h = harness();
      h.emit(event('done', { status }, {
        sessionInstanceId: h.session.instanceId, sessionTurnGeneration: 0,
      }));
      await microtasks();
      expect(h.deps.onPluginTaskTerminal).toHaveBeenCalledWith('task', {
        instanceId: h.session.instanceId, generation: 0,
      }, status, undefined, undefined);
      if (status !== 'completed') {
        expect(h.deps.onPluginTaskTerminal.mock.invocationCallOrder[0]).toBeLessThan(
          h.deps.onUnsuccessfulProductTurn.mock.invocationCallOrder[0],
        );
      }
      await h.dispose();
    },
  );

  it.each([
    ...(['continued', 'rejected', 'generic-continued', 'generic-rejected', 'unheld'] as const)
      .map(outcome => ({ outcome, terminal: 'error' as const })),
    ...(['continued', 'rejected', 'generic-continued', 'generic-rejected'] as const)
      .flatMap(outcome => (['done', 'failed-done'] as const).map(terminal => ({ outcome, terminal }))),
  ])(
    'retains persisted product callers through a group capacity hold: $terminal / $outcome', async ({ outcome, terminal }) => {
      const h = harness();
      const gate = createDeferredProductTurnFailureGate();
      const successful = h.deps.onSuccessfulProductTurn;
      const unsuccessful = h.deps.onUnsuccessfulProductTurn;
      const adapters = h.dependencies as {
        -readonly [K in 'deferUnsuccessfulProductTurn' | 'onSuccessfulProductTurn'
          | 'onUnsuccessfulProductTurn' | 'stashProviderGroupHeldError']: SessionEventDependencies[K];
      };
      const deferOwner = vi.fn((...args: Parameters<typeof gate.defer>) => gate.defer(...args));
      adapters.deferUnsuccessfulProductTurn = deferOwner;
      adapters.onSuccessfulProductTurn = async (_sessionId, owner) => {
        if (owner) gate.clear(owner);
        await successful();
      };
      adapters.onUnsuccessfulProductTurn = createProductTurnFailureFinalizer({
        gate,
        isCurrentOwner: owner => owner.session === h.session,
        commitActivity: () => {},
        settlePluginTasks: (sessionId, execution, inputClientIds) =>
          h.deps.onPluginTaskTerminal(sessionId, execution, 'failed', undefined, inputClientIds),
        interrupt: unsuccessful,
      });
      h.deps.agentInputCoordinatorHolder.getActiveInputClientIds.mockReturnValue([
        'plugin-target:original', 'plugin-target:steered', 'human-steer',
      ]);
      const settleFailure = (sessionId: string) => gate.settle(
        sessionId,
        owner => owner.session === h.session && owner.instanceId === h.session.instanceId
          && owner.generation === h.session.getTurnGeneration(),
        owner => { void h.dependencies.onUnsuccessfulProductTurn?.(sessionId, owner); },
      );
      const held = createProviderGroupHeldTurnErrors<unknown>({
        ownerKey: () => 'account', capture: (_sessionId, data) => data,
        persist: vi.fn(), surface: vi.fn(), settleFailure,
        releaseHold: () => {
          h.deps.agentInputCoordinatorHolder.getProviderGroupSwitchHoldId.mockReturnValue(null);
          return true;
        },
      });
      adapters.stashProviderGroupHeldError = outcome === 'unheld'
        ? () => false : (...args) => held.stash(...args);
      const book = new AutoResumeBookkeeping({
        persistSuppressedError: vi.fn(), surfaceSuppressedError: settleFailure,
        markOutcome: vi.fn(), rollbackGuardPendingResume: vi.fn(), abandonTakeover: vi.fn(),
      });
      const failure = { message: 'model at capacity', reason: 'upstream-overload' };
      const generation = h.session.getTurnGeneration();
      const execution = { sessionInstanceId: h.session.instanceId, sessionTurnGeneration: generation };
      try {
        h.deps.agentInputCoordinatorHolder.getProviderGroupSwitchHoldId.mockReturnValue(3);
        if (terminal !== 'error') {
          vi.spyOn(h.session, 'getObservedCurrentTurnTerminal').mockReturnValue({
            kind: 'error', generation, ...failure,
          });
          (h.deps as { stashProviderGroupHeldWorkerTerminal?: unknown }).stashProviderGroupHeldWorkerTerminal = vi.fn();
        }
        h.emit(terminal === 'error' ? event('error', failure, execution)
          : event('done', terminal === 'failed-done' ? { status: 'failed' } : {}, execution));
        if (outcome === 'unheld') {
          expect(deferOwner).not.toHaveBeenCalled();
          expect(unsuccessful).toHaveBeenCalledOnce();
          expect(h.deps.onPluginTaskTerminal).toHaveBeenCalled();
          return;
        }
        expect(h.deps.onPluginTaskTerminal.mock.calls.length).toBe(0);
        if (!outcome.endsWith('continued')) {
          h.deps.agentInputCoordinatorHolder.getActiveInputClientIds.mockReturnValue(['plugin-target:next']);
        }
        expect(unsuccessful).not.toHaveBeenCalled();
        expect(successful).not.toHaveBeenCalled();
        expect(deferOwner).toHaveBeenCalledOnce();
        expect(gate.pending('task')).toMatchObject({
          session: h.session, instanceId: execution.sessionInstanceId, generation,
        });
        expect(effects.fn('onTurnErrorEvent')).not.toHaveBeenCalled();
        if (terminal === 'error') {
          h.deps.autoResumeBookkeeping.consumeFailedTurnCompletionTail.mockReturnValueOnce(true);
          h.emit(event('done', {}, execution));
          expect(deferOwner).toHaveBeenCalledOnce();
          expect(h.deps.onPluginTaskTerminal).not.toHaveBeenCalled();
        }

        if (outcome.startsWith('generic-')) {
          book.stashSuppressedError('task', held.takeForRecovery('task', 3));
          h.deps.agentInputCoordinatorHolder.getProviderGroupSwitchHoldId.mockReturnValue(null);
          held.release('task', 3);
          expect(unsuccessful).not.toHaveBeenCalled();
          expect(gate.pending('task')).toBeDefined();
        }
        const continued = outcome.endsWith('continued');
        if (continued) {
          held.discard('task', 3);
          book.discardSuppressedError('task');
          h.emit(event('done', { status: 'completed', result: 'Recovered reply' }, execution));
        }
        held.release('task', 3);
        held.release('task', 3);
        book.surfaceSuppressedError('task');
        book.surfaceSuppressedError('task');
        await microtasks();
        expect(h.deps.onPluginTaskTerminal).toHaveBeenCalledExactlyOnceWith('task', expect.objectContaining({
          instanceId: execution.sessionInstanceId, generation,
        }), continued ? 'completed' : 'failed', undefined, ['plugin-target:original', 'plugin-target:steered']);
        expect(successful).toHaveBeenCalledTimes(continued ? 1 : 0);
        expect(unsuccessful).toHaveBeenCalledTimes(continued ? 0 : 1);
        expect(gate.pending('task')).toBeUndefined();
      } finally {
        await h.dispose();
      }
    },
  );
  it.each([
    ['zh-CN', 'Pi 扩展未能完成刷新。请重启 Cindy 后再使用 Pi。'],
    ['zh-TW', 'Pi 擴充功能未能完成重新整理。請重新啟動 Cindy 後再使用 Pi。'],
    ['en', 'Pi extensions could not be refreshed. Restart Cindy before using Pi again.'],
    ['ja', 'Pi 拡張機能を更新できませんでした。Pi を再び使用する前に Cindy を再起動してください。'],
    ['ko', 'Pi 확장을 새로 고치지 못했습니다. Pi를 다시 사용하기 전에 Cindy를 다시 시작하세요.'],
  ] as const)('persists and broadcasts localized post-terminal recovery in %s', async (locale, text) => {
    setMainLocale(locale);
    const h = harness();
    h.deps.redactEventForRenderer.mockImplementation((value: AgentEvent) => value);
    h.emit(event('done', { status: 'completed', result: 'saved' }, { source: 'pi' }));
    const data = { isFinal: true, text: '[Cindy Pi package runtime convergence receipt] {"recoveryAction":"restart-cindy-to-refresh-packages"}' };
    const receipt = event('text', data, {
      source: 'pi', runtimeRecovery: true,
      sessionInstanceId: h.session.instanceId, sessionTurnGeneration: 0,
    });
    effects.fn('onAssistantTextEvent').mockClear();
    effects.fn('broadcast').mockClear();
    h.emit(receipt);
    expect(effects.fn('onAssistantTextEvent')).toHaveBeenCalledWith('task', { ...data, text }, null, undefined);
    expect(effects.fn('broadcast')).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      sessionId: 'task', event: { ...receipt, data: { ...data, text } },
    }));
    expect(receipt.data).toEqual(data);
    expect(h.activity.isSessionInTurn('task')).toBe(false);
    expect(h.handle.send).not.toHaveBeenCalled();
    await h.dispose();
  });

  it('keeps a Host runtime-recovery notice out of Orca worker capture while still persisting it', async () => {
    const h = harness();
    const data = { isFinal: true, text: 'restart-cindy-to-refresh-packages' };
    h.emit(event('text', data, { source: 'pi', runtimeRecovery: true }));
    expect(h.deps.orcaTeamServiceForEvents.captureWorkerText).not.toHaveBeenCalled();
    expect(effects.fn('onAssistantTextEvent')).toHaveBeenCalledOnce();
    h.emit(event('text', { isFinal: true, text: 'real worker reply' }, { source: 'pi' }));
    expect(h.deps.orcaTeamServiceForEvents.captureWorkerText).toHaveBeenCalledWith('task', 'real worker reply', { isFinal: true });
    await h.dispose();
  });

  it.each(['turn', 'background'] as const)(
    'commits plugin engine authoritative text segments in %s scope without closing the turn',
    async (scope) => {
      const h = harness();
      Object.defineProperty(h.session, 'agentKind', { value: 'acp' });
      effects.fn('getSessionTextSnapshot').mockReturnValue({ persistId: 'assistant-row' });
      const turnMeta = scope === 'background' ? { turnScope: 'background' as const } : {};
      try {
        if (scope === 'turn') h.emit(event('status', { isRunning: true }));
        effects.calls.length = 0;
        h.emit(event('text', { text: 'The content', isFinal: false }, turnMeta));
        h.emit(event('text', { text: 'Partial non-full', isFinal: true, isFullText: false }, turnMeta));
        expect(effects.fn('flushAssistantBlock')).not.toHaveBeenCalled();

        effects.calls.length = 0;
        h.emit(event('text', { text: 'The content is `finished`', isFinal: true, isFullText: true }, turnMeta));
        expect(effects.fn('flushAssistantBlock')).toHaveBeenCalledOnce();
        expect(effects.fn('onAssistantTextEvent').mock.invocationCallOrder.at(-1))
          .toBeLessThan(effects.fn('flushAssistantBlock').mock.invocationCallOrder[0]);
        ordered('flushAssistantBlock', 'broadcast');
        expect(effects.fn('markAssistantTurnCompleted')).not.toHaveBeenCalled();
        expect(effects.fn('resetTurnPersistState')).not.toHaveBeenCalled();
        expect(h.activity.isSessionInTurn('task')).toBe(scope === 'turn');
      } finally {
        await h.dispose();
      }
    },
  );

  it('lets ACP settle only the plan owned by the terminal event', async () => {
    const h = harness(undefined, 'acp');
    try {
      const previous = event('done', { acpPlanTurnId: 'previous', stopReason: 'end_turn' }, { source: undefined });
      h.emit(previous);
      expect(effects.fn('persistAcpPlanTerminal')).toHaveBeenCalledWith('task', expect.objectContaining(previous));
      expect(effects.fn('clearCodexPlanRowsForSession')).not.toHaveBeenCalled();
    } finally {
      await h.dispose();
    }
  });

  it('preserves ordinary Pi text without the Host recovery marker', async () => {
    const h = harness();
    const data = { isFinal: true, text: 'partial: restart-cindy-to-refresh-packages' };
    h.emit(event('text', data, { source: 'pi' }));
    expect(effects.fn('onAssistantTextEvent')).toHaveBeenCalledWith('task', data, null, undefined);
    await h.dispose();
  });

  it.each(['claude-code', 'codex'] as const)('keeps %s continuation segments running, then seals the final product boundary', async (source) => {
    const h = harness();
    Object.defineProperty(h.session, 'agentKind', { value: source });
    vi.setSystemTime(1000);
    h.emit(event('status', { isRunning: true }, { source }));
    effects.fn('consumeLastAssistantPersistId').mockReturnValueOnce('segment-row');
    vi.setSystemTime(3000);
    h.emit(event('done', {}, { source, turnContinuationId: 0 }));
    expect(h.deps.onSuccessfulProductTurn).not.toHaveBeenCalled();
    expect(h.deps.onUnsuccessfulProductTurn).not.toHaveBeenCalled();
    expect(h.activity.isSessionInTurn('task')).toBe(true);
    expect(h.deps.notifyGoalIdleAfterTurnSettled).not.toHaveBeenCalled();
    expect(effects.fn('turn-drain')).not.toHaveBeenCalled();
    expect(h.deps.gitSnapshotCoordinator.onTurnEnd).not.toHaveBeenCalled();
    expect(effects.fn('clearCodexPlanRowsForSession')).not.toHaveBeenCalled();
    expect(effects.fn('resetTurnPersistState')).toHaveBeenCalledOnce();
    await microtasks();
    expect(h.deps.orcaTeamServiceForEvents.handleWorkerTerminalTurn).not.toHaveBeenCalled();
    expect(h.deps.orcaTeamServiceForEvents.noteWorkerProductTerminal).not.toHaveBeenCalled();
    effects.fn('recordTurnUsageOnMessage').mockClear();
    vi.setSystemTime(5000);
    h.emit(event('done', { total_cost_usd: 0, duration_ms: 20 }, { source }));
    expect(h.activity.isSessionInTurn('task')).toBe(false);
    expect(h.deps.notifyGoalIdleAfterTurnSettled).toHaveBeenCalledOnce();
    await microtasks();
    if (source === 'claude-code') {
      expect(effects.fn('recordTurnUsageOnMessage')).toHaveBeenCalledWith({
        sessionId: 'task',
        clientId: 'segment-row',
        turnUsageDetails: expect.objectContaining({ turnDurationMs: 4000 }),
      });
    } else {
      expect(effects.fn('recordTurnUsageOnMessage')).not.toHaveBeenCalled();
    }
    await h.dispose();
  });

  it.each(GIT_SETTLEMENT_SEQUENCES)('settles the Git baseline of $name as the shared table says', async ({ steps, desktop }) => {
    const h = harness();
    h.emit(event('status', { isRunning: true }));
    effects.calls.length = 0;
    for (const step of steps) {
      if (step === 'stop') continue;
      if (step === 'error') h.emit(event('error', { message: 'provider failed', isTerminal: true }));
      else h.emit(event('done', {}, step === 'continuation-done' ? { turnContinuationId: 0 } : {}));
    }
    await microtasks();
    expect(effects.calls.filter(call => call === 'git-end' || call === 'git-abort').map(call => call.slice(4))).toEqual(desktop);
    await h.dispose();
  });

  it('delivers one worker instruction and settles the empty Pi Lead turn without a continuation', async () => {
    const h = harness(undefined, 'pi');
    effects.fn('piUsageToTokens').mockReturnValueOnce({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 });
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createPiTranslateContext(h.deps.log);
    const registry = new XdtHelperToolRegistry();
    const sendToWorker = vi.fn(async () => ({
      ok: true as const, workerId: 'worker', workerSessionId: 'worker-session', agentKind: 'pi' as const, wakeKind: 'already-active' as const,
      targetTitle: null, targetLastUserSendAt: null,
    }));
    registerSendToWorkerTool(registry, {
      getSessionContext: () => ({ sessionId: 'task' }), sendToWorker, interruptWorker: vi.fn(),
    });
    const args = { server: 'cindy_orca', tool: 'send_to_worker', args: { target_session_id: 'worker', message: 'Inspect the change' } };
    const call = { toolName: 'cindy_mcp_call_tool', toolCallId: 'send' };
    translatePiEvent({ type: 'agent_start' }, queue, ctx);
    translatePiEvent({ type: 'tool_execution_start', ...call, args }, queue, ctx);
    const result = await registry.call(args.tool, args.args);
    translatePiEvent({ type: 'tool_execution_end', ...call, result, isError: result.isError === true }, queue, ctx);
    translatePiEvent({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [] } }, queue, ctx);
    translatePiEvent({ type: 'agent_settled' }, queue, ctx);
    queue.end();
    for await (const projected of queue) h.emit(projected);
    await vi.advanceTimersByTimeAsync(1500);
    expect(sendToWorker).toHaveBeenCalledExactlyOnceWith({
      callerLeadSessionId: 'task', targetSessionId: 'worker', message: 'Inspect the change',
    });
    expect(h.deps.handleSilentStopTurnEnd).not.toHaveBeenCalled();
    expect(h.activity.isSessionInTurn('task')).toBe(false);
    await h.dispose();
  });

  it('keeps the silent-stop decision window running and rejects an unowned late terminal', async () => {
    const h = harness();
    h.emit(event('done', { silentStop: true }));
    expect(h.activity.isSessionInTurn('task')).toBe(true);
    expect(h.deps.notifyGoalIdleAfterTurnSettled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1500);
    expect(h.deps.handleSilentStopTurnEnd).toHaveBeenCalledOnce();
    h.deps.silentStopTurnLeaseGate.turnLeaseIdForEvent.mockReturnValue(undefined as never);
    effects.fn('broadcast').mockClear();
    h.emit(event('done', { silentStop: true }));
    expect(effects.fn('broadcast')).not.toHaveBeenCalled();
    await h.dispose();
  });

  it.each(['pi', 'claude-code', 'codex'] as const)(
    'records the applied %s context after status delivery without catalog substitution',
    async (agentKind) => {
      const h = harness();
      Object.defineProperty(h.session, 'agentKind', { value: agentKind });
      effects.fn('resolveVerifiedContextWindow').mockReturnValue(1_050_000);
      for (const contextWindow of [1_000, 32_000, 500_000]) {
        h.emit(event('status', {
          isRunning: false, status: 'Done', contextTokens: 6_000, contextWindow,
        }, { source: agentKind }));
        ordered('broadcast', 'recordSessionContextSnapshot');
        expect(effects.fn('recordSessionContextSnapshot'))
          .toHaveBeenLastCalledWith('task', 6_000, contextWindow);
      }
      await h.dispose();
    },
  );

  it('preserves persisted Pi usage for empty failed Done and accepts authoritative zero compaction', async () => {
    const h = harness(undefined, 'pi');
    const { sqlite, db, writes } = captureContextWrites();
    try {
      sqlite.prepare('UPDATE sessions SET context_tokens = ?, context_window = ?, context_window_runtime = ?').run(180_000, 1_000_000, 1_000_000);
      h.emit(event('status', { isRunning: false, status: 'Done', contextTokens: 0, contextWindow: 1_000_000 }, { source: 'pi' }));
      await Promise.all(writes);
      expect(effects.fn('recordSessionContextSnapshot')).not.toHaveBeenCalled();
      expect(sqlite.prepare('SELECT context_tokens FROM sessions').get()).toEqual({ context_tokens: 180_000 });
      h.emit(event('status', { isRunning: false, status: 'Done', contextTokens: 0, contextWindow: 1_000_000,
        contextSnapshotAuthoritative: true }, { source: 'pi', turnScope: 'background' }));
      await Promise.all(writes);
      expect(sqlite.prepare('SELECT context_tokens FROM sessions').get()).toEqual({ context_tokens: 0 });
    } finally {
      await Promise.all(writes);
      clearCurrentDbClient(db);
      sqlite.close();
      await h.dispose();
    }
  });

  it.each([
    ['empty result', undefined, undefined, { input_tokens: 0, output_tokens: 0 }],
    ['output-only result', undefined, undefined, { input_tokens: 0, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }],
    ['zero-prompt delta', undefined, { input_tokens: 0, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, undefined],
    ['zero-prompt delta after measured start', { input_tokens: 320_000 }, { input_tokens: 0, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, undefined],
    ['output-only result after measured start', { input_tokens: 320_000 }, { input_tokens: 320_000, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, { input_tokens: 0, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }],
  ] as const)('retains the persisted Claude context when a resumed turn stops with %s', async (_label, startUsage, deltaUsage, resultUsage) => {
    const h = harness(undefined, 'claude-code');
    const { sqlite, db, writes } = captureContextWrites();
    const tracker = new UsageTracker();
    tracker.setContextWindow(1_048_576);
    const queue = createAsyncQueue<AgentEvent>();
    try {
      sqlite.prepare('UPDATE sessions SET context_tokens = ?, context_window = ?, context_window_runtime = ?').run(320_000, 1_048_576, 1_048_576);
      const ctx = {
        rt: newRuntimeState(),
        turn: {
          text: '', toolUses: 0, apiCalls: 0, sawCompactBoundary: false,
          hasEmittedText: false, uiEmittedText: '', pendingApiError: null,
          interruptRequested: true, generation: 0, interruptGeneration: 0,
          lastAssistantMsgHadSubstance: false,
        },
        log: h.deps.log,
        getModel: () => 'claude-opus-4-6',
        getEffort: () => 'high', getPermissionMode: () => 'acceptEdits',
        getSdkSessionId: () => 'native-history', onSessionId: vi.fn(), getLogTitle: () => undefined,
        getModelContextWindow: () => 1_048_576,
        tracker, preserveUnmeasuredContext: true,
      };
      if (startUsage) {
        translateSdkMessage({
          type: 'stream_event',
          event: { type: 'message_start', message: { id: 'measured-request', usage: startUsage } },
        }, queue, ctx);
      }
      if (deltaUsage) {
        translateSdkMessage({
          type: 'stream_event',
          event: { type: 'message_delta', usage: deltaUsage },
        }, queue, ctx);
      }
      translateSdkMessage({
        type: 'result', subtype: 'success', result: 'stopped', total_cost_usd: 0,
        ...(resultUsage ? { usage: resultUsage } : {}),
      }, queue, ctx);
      queue.end();
      h.emit(event('status', { isRunning: true }, { source: 'claude-code' }));
      for await (const translated of queue) h.emit(translated);
      await Promise.all(writes);
      if (startUsage) {
        expect(effects.fn('recordSessionContextSnapshot')).toHaveBeenCalledWith('task', 320_000, 1_048_576);
      } else {
        expect(effects.fn('recordSessionContextSnapshot')).not.toHaveBeenCalled();
      }
      const reopened = new Database(sqlite.serialize());
      try {
        const row = reopened.prepare('SELECT context_tokens AS contextTokens, context_window AS contextWindow FROM sessions').get() as { contextTokens: number; contextWindow: number };
        expect(row).toEqual({ contextTokens: 320_000, contextWindow: 1_048_576 });
        expect(resolveModelSwitchContextTokens(row, tracker.snapshot().contextTokens)).toEqual({
          contextTokensKnown: true, contextTokens: 320_000,
        });
      } finally { reopened.close(); }
    } finally {
      await Promise.all(writes);
      clearCurrentDbClient(db);
      sqlite.close();
      await h.dispose();
    }
  });

  it('retains the persisted Pi context when a resumed turn stops before usage', async () => {
    const h = harness(undefined, 'pi');
    const { sqlite, db, writes } = captureContextWrites();
    const ctx = createPiTranslateContext(h.deps.log);
    ctx.contextWindow = 200_000;
    ctx.preserveUnmeasuredContext = true;
    const queue = createAsyncQueue<AgentEvent>();
    try {
      sqlite.prepare('UPDATE sessions SET context_tokens = ?, context_window = ?, context_window_runtime = ?').run(320_000, 200_000, 200_000);
      translatePiEvent({ type: 'agent_start' }, queue, ctx);
      translatePiEvent({ type: 'agent_settled' }, queue, ctx);
      queue.end();
      h.emit(event('status', { isRunning: true }, { source: 'pi' }));
      for await (const translated of queue) {
        if (translated.type === 'status') h.emit(translated);
      }
      await Promise.all(writes);
      expect(effects.fn('recordSessionContextSnapshot')).not.toHaveBeenCalled();
      const reopened = new Database(sqlite.serialize());
      try {
        const row = reopened.prepare('SELECT context_tokens AS contextTokens, context_window AS contextWindow FROM sessions').get() as { contextTokens: number; contextWindow: number };
        expect(row).toEqual({ contextTokens: 320_000, contextWindow: 200_000 });
      } finally { reopened.close(); }
    } finally {
      await Promise.all(writes);
      clearCurrentDbClient(db);
      sqlite.close();
      await h.dispose();
    }
  });

  it.each([false, true])('persists remote Pi compaction across split delivery (state first=%s)', async (stateFirst) => {
    const oldUsage = { tokenUsage: 0, costUsd: 0, contextTokens: 579216, contextWindow: 272000 };
    const proxy = createRemoteAgentHandle({
      started: { id: 'remote', agentKind: 'pi', model: 'test', shadowDir: '/remote', methods: [],
        state: { usage: oldUsage, turnRunning: true } },
      link: { live: async () => null, ensure: vi.fn(), begin: () => () => {}, close: async () => {} },
      workspace: new ExecutorWorkspace({ workingDir: process.cwd() }),
      recordApproval: vi.fn(), newId: () => 'request', dispose: async () => {},
    });
    const h = harness(proxy.handle);
    const iterator = proxy.handle.events()[Symbol.asyncIterator]();
    const deliver = async (value: AgentEvent) => {
      proxy.onEvent(value);
      const next = await iterator.next();
      expect(next.done).toBe(false);
      h.emit(next.value!);
    };
    const { sqlite, db, writes } = captureContextWrites();
    try {
      await deliver(event('status', { isRunning: true }, { source: 'pi' }));
      const boundary = event('compact_boundary', { postTokens: 46703 }, { source: 'pi' });
      await deliver(boundary);
      expect(proxy.handle.getUsageSnapshot().contextTokens).toBe(579216);
      expect(effects.fn('recordSessionContextSnapshot')).not.toHaveBeenCalled();
      const usage = { ...oldUsage, contextTokens: 46703 };
      if (stateFirst) proxy.onState({ usage });
      effects.calls.length = 0;
      await deliver(event('status', { ...usage, isRunning: true, status: 'Working…',
        contextSnapshotAuthoritative: true }, { source: 'pi' }));
      ordered('broadcast', 'recordSessionContextSnapshot');
      await Promise.all(writes);
      if (!stateFirst) proxy.onState({ usage });
      const reopened = new Database(sqlite.serialize());
      try {
        expect(reopened.prepare('SELECT context_tokens, context_window, context_window_runtime FROM sessions').get()).toEqual({
          context_tokens: 46703, context_window: 272000, context_window_runtime: 272000,
        });
      } finally { reopened.close(); }
      expect(h.activity.isSessionInTurn('task')).toBe(true);
      expect(h.deps.notifyGoalIdleAfterTurnSettled).not.toHaveBeenCalled();
      proxy.onState({ usage: { ...usage, contextTokens: 58000 } });
      await deliver(boundary);
      expect(effects.fn('recordSessionContextSnapshot')).toHaveBeenCalledTimes(1);
      await deliver(event('tool_use', { toolUseId: 'after-compact', toolName: 'read', input: {} }, { source: 'pi' }));
      expect(effects.fn('onToolUseEvent')).toHaveBeenCalled();
      expect(h.activity.isSessionInTurn('task')).toBe(true);
    } finally {
      await Promise.all(writes);
      clearCurrentDbClient(db);
      sqlite.close();
      await h.dispose();
      await iterator.return?.();
    }
  });

  it.each([
    ['missing', undefined, {}],
    ['NaN', NaN, {}],
    ['negative', -1, {}],
    ['infinite', Infinity, {}],
    ['old generation', 46703, { sessionTurnGeneration: -1 }],
    ['old instance', 46703, { sessionInstanceId: 'retired-instance' }],
    ['background', 46703, { turnScope: 'background' as const }],
  ])('does not persist a %s compaction over active work', async (_label, postTokens, scope) => {
    const h = harness();
    h.emit(event('status', { isRunning: true }, { source: 'pi' }));
    h.emit(event('compact_boundary', { postTokens }, { source: 'pi', ...scope }));
    h.emit(event('status', { isRunning: true, status: 'Working…', contextSnapshotAuthoritative: true,
      contextTokens: postTokens, contextWindow: 272000 }, { source: 'pi', ...scope }));
    expect(effects.fn('recordSessionContextSnapshot')).not.toHaveBeenCalled();
    await h.dispose();
  });

  it.each([
    ['xd', 1],
    [null, 1],
    ['openai', 0],
    ['custom-provider', 0],
  ] as const)('reports a Cindy AI key rejection at turn end for provider %s (%s times)', async (providerId, reports) => {
    const h = harness();
    h.deps.reportAgentCindyGatewayKeyRejected.mockClear();
    h.deps.isGatewayProxyTokenRecoveryErrorEvent.mockImplementation((_sessionId, value) =>
      isGatewayProxyTokenRecoveryErrorEventForProvider(providerId, value));
    try {
      h.emit(event('error', {
        message: 'Authentication failed',
        reason: GATEWAY_PROXY_TOKEN_INVALID_REASON,
      }));
      expect(h.deps.reportAgentCindyGatewayKeyRejected).toHaveBeenCalledTimes(reports);
      if (reports > 0) expect(h.deps.reportAgentCindyGatewayKeyRejected).toHaveBeenCalledWith();
    } finally { await h.dispose(); }
  });

  it('does not report other Cindy AI turn failures or retryable key errors', async () => {
    const h = harness();
    h.deps.reportAgentCindyGatewayKeyRejected.mockClear();
    h.deps.isGatewayProxyTokenRecoveryErrorEvent.mockImplementation((_sessionId, value) =>
      isGatewayProxyTokenRecoveryErrorEventForProvider('xd', value));
    try {
      h.emit(event('error', { message: 'Rate limited' }));
      h.emit(event('error', {
        message: 'Authentication failed',
        reason: GATEWAY_PROXY_TOKEN_INVALID_REASON,
        isTerminal: false,
      }));
      expect(h.deps.reportAgentCindyGatewayKeyRejected).not.toHaveBeenCalled();
    } finally { await h.dispose(); }
  });

  it('keeps a retryable error running without resetting persistence', async () => {
    const h = harness();
    h.activity.setSessionInTurn('task', true);
    h.emit(event('error', { message: 'retrying', isTerminal: false }));
    expect(h.activity.isSessionInTurn('task')).toBe(true);
    expect(h.deps.notifyGoalIdleAfterTurnSettled).not.toHaveBeenCalled();
    expect(effects.fn('resetTurnPersistState')).not.toHaveBeenCalled();
    expect(effects.fn('turn-drain')).not.toHaveBeenCalled();
    expect(h.deps.gitSnapshotCoordinator.onTurnAbort).not.toHaveBeenCalled();
    expect(effects.fn('broadcast')).toHaveBeenCalledOnce();
    await h.dispose();
  });

  it.each(['matched', 'unmatched', 'stopped'])('passes only coordinator-bound Codex body-limit input to persistence (%s)', async status => {
    const h = harness();
    const readBound = vi.fn(() => status === 'unmatched' ? undefined : 'failed-input');
    Object.assign(h.deps.agentInputCoordinatorHolder, {
      getLocalCodexBodyLimitInput: readBound,
      isSettledStoppedTurn: () => status === 'stopped',
    });
    h.deps.agentInputCoordinatorHolder.getActiveInputClientId.mockReturnValue('unverified-active');
    const stamp = { sessionInstanceId: h.session.instanceId, sessionTurnGeneration: h.session.getTurnGeneration() };
    try {
      h.emit(event('error', {
        message: 'request body too large: ≥48000000 bytes exceeds proxy limit of 44040192 bytes',
        reason: 'codex-local-request-body-limit',
        codexBodyLimitInputClientId: 'unverified-event',
      }, stamp));
      if (status === 'stopped') expect(readBound).not.toHaveBeenCalled();
      else expect(readBound).toHaveBeenCalledWith('task', stamp.sessionTurnGeneration, stamp.sessionInstanceId);
      const call = vi.mocked(effects.fn('onTurnErrorEvent')).mock.calls.at(-1);
      expect(call?.[0]).toBe('task');
      const persistedData = call?.[1] as Record<string, unknown>;
      expect(persistedData.message).toBe('request body too large: ≥48000000 bytes exceeds proxy limit of 44040192 bytes');
      expect(persistedData.codexBodyLimitInputClientId).toBe(status === 'matched' ? 'failed-input' : undefined);
      expect('codexBodyLimitInputClientId' in persistedData).toBe(status === 'matched');
      expect(persistedData.reason).toBe(status === 'matched' ? 'codex-local-request-body-limit' : undefined);
      expect('reason' in persistedData).toBe(status === 'matched');
      if (status !== 'stopped') expect(call?.[2]).toEqual(expect.objectContaining({ replyToClientId: 'unverified-active' }));
      expect(call?.[3]).toBe('error-row');
    } finally { await h.dispose(); }
  });

  it('withholds Codex body-limit recovery guidance when the session cannot rebuild', async () => {
    const h = harness();
    Object.assign(h.deps.agentInputCoordinatorHolder, {
      getLocalCodexBodyLimitInput: vi.fn(() => 'failed-input'),
    });
    h.deps.isCodexLocalRequestBodyLimitRecoveryEligible.mockReturnValue(false);
    const stamp = { sessionInstanceId: h.session.instanceId, sessionTurnGeneration: h.session.getTurnGeneration() };
    try {
      h.emit(event('error', {
        message: 'request body too large: ≥48000000 bytes exceeds proxy limit of 44040192 bytes',
        reason: 'codex-local-request-body-limit',
        codexBodyLimitInputClientId: 'unverified-event',
      }, stamp));
      const call = vi.mocked(effects.fn('onTurnErrorEvent')).mock.calls.at(-1);
      const persistedData = call?.[1] as Record<string, unknown>;
      expect(persistedData.message).toBe('request body too large: ≥48000000 bytes exceeds proxy limit of 44040192 bytes');
      expect('codexBodyLimitInputClientId' in persistedData).toBe(false);
      expect('reason' in persistedData).toBe(false);
    } finally { await h.dispose(); }
  });

  it('reserves the live error identity before delivery, then seals and persists before drain/reset', async () => {
    const h = harness();
    h.activity.setSessionInTurn('task', true);
    effects.fn('consumeLastAssistantPersistId').mockReturnValue('assistant-row');
    effects.fn('consumeLastTopLevelAssistantPersistId').mockReturnValue('assistant-row');
    h.emit(event('error', { message: 'provider secret', reason: 'sdk_crash' }));
    ordered(
      'reserve',
      'broadcast',
      'island',
      'goal',
      'credentials',
      'runtime',
      'git-abort',
      'flushAssistantBlock',
      'flushOrphanToolResults',
      'markAssistantTurnFailed',
      'onTurnErrorEvent',
      'persistCodexPlanOnTerminalError',
      'turn-drain',
      'clearCodexPlanRowsForSession',
      'preserveTurnPersistStateForBackground',
      'resetTurnPersistState',
    );
    expect(effects.fn('broadcast')).toHaveBeenCalledWith(
      'maker:event',
      expect.objectContaining({
        event: expect.objectContaining({ data: { redacted: true } }),
        persistId: 'error-row',
      }),
    );
    expect(effects.fn('onTurnErrorEvent')).toHaveBeenCalledWith(
      'task',
      { message: 'provider secret', reason: 'sdk_crash' },
      null,
      'error-row',
    );
    await h.dispose();
  });

  it('keeps a compat self-heal error off the wire while the rollover recovers', async () => {
    const h = harness();
    h.activity.setSessionInTurn('task', true);
    const tryRecover = vi.fn(async () => true);
    (h.deps as { contextOverflowRolloverHolder: unknown }).contextOverflowRolloverHolder = {
      claim: vi.fn(() => 'claimed' as const),
      tryRecover,
    };
    h.emit(event('error', {
      reason: 'unsupported-request-option',
      message: '400: {"param":"prompt_cache_retention","type":"invalid_request_error"}',
    }));
    expect(tryRecover).toHaveBeenCalledWith(
      'task',
      expect.objectContaining({ reason: 'unsupported-request-option' }),
      { instanceId: undefined, generation: undefined },
    );
    expect(effects.fn('broadcast')).not.toHaveBeenCalled();
    await Promise.resolve();
    await Promise.resolve();
    expect(h.deps.overflowSuppressedBroadcasts.size).toBe(0);
    await h.dispose();
  });

  it('flushes a suppressed compat error when no rollover owner can surface it', async () => {
    const h = harness();
    h.activity.setSessionInTurn('task', true);
    h.emit(event('error', {
      reason: 'unsupported-request-option',
      message: '400: {"param":"prompt_cache_retention","type":"invalid_request_error"}',
    }));
    expect(effects.fn('broadcast')).toHaveBeenCalledWith(
      'maker:event',
      expect.objectContaining({ persistId: undefined }),
    );
    expect(h.deps.overflowSuppressedBroadcasts.size).toBe(0);
    await h.dispose();
  });

  it('holds the same terminal errors as the Host context recovery', async () => {
    const hostModule = 'context-recovery.ts';
    const { holdsOverflowBroadcast } = await import(`../../../../../host/src/agent/${hostModule}`) as {
      holdsOverflowBroadcast(session: { remoteHostId?: string | null }, event: AgentEvent): boolean;
    };
    const { CODEX_HISTORY_OVERSIZED_REASON, CONTEXT_OVERFLOW_REASON, UNSUPPORTED_REQUEST_OPTION_REASON } = await import('@cindy/maker-core');
    const cases: Array<[string, unknown]> = [
      ['context overflow', { reason: CONTEXT_OVERFLOW_REASON, message: 'prompt is too long' }],
      ['context overflow by message', { message: 'prompt is too long: 210000 tokens > 200000 maximum' }],
      ['oversized history', { reason: CODEX_HISTORY_OVERSIZED_REASON, message: 'history too large' }],
      ['unsupported request option', { reason: UNSUPPORTED_REQUEST_OPTION_REASON, message: 'rejected option' }],
      ['retryable overflow', { reason: CONTEXT_OVERFLOW_REASON, message: 'prompt is too long', isTerminal: false }],
      ['ordinary failure', { message: 'boom', reason: 'sdk_crash' }],
    ];
    for (const [name, data] of cases) {
      const h = harness();
      h.activity.setSessionInTurn('task', true);
      (h.deps.agentInputCoordinatorHolder as { isAutoResumeDeferred: ReturnType<typeof vi.fn> })
        .isAutoResumeDeferred.mockReturnValue(true);
      const terminal = event('error', data);
      h.emit(terminal);
      expect(holdsOverflowBroadcast(h.session, terminal), name).toBe(h.deps.overflowSuppressedBroadcasts.size === 1);
      await h.dispose();
    }
  });

  it('does not flush a stale suppressed error onto a later unrelated error', async () => {
    const h = harness();
    h.activity.setSessionInTurn('task', true);
    const coordinator = h.deps.agentInputCoordinatorHolder as {
      isAutoResumeDeferred: ReturnType<typeof vi.fn>;
    };
    coordinator.isAutoResumeDeferred.mockReturnValue(true);
    h.emit(event('error', {
      reason: 'unsupported-request-option',
      message: '400: {"param":"prompt_cache_retention","type":"invalid_request_error"}',
    }));
    expect(h.deps.overflowSuppressedBroadcasts.size).toBe(1);

    coordinator.isAutoResumeDeferred.mockReturnValue(false);
    h.emit(event('error', { message: 'boom', reason: 'sdk_crash' }));
    expect(h.deps.overflowSuppressedBroadcasts.size).toBe(0);
    expect(effects.fn('broadcast')).toHaveBeenCalled();
    for (const call of effects.fn('broadcast').mock.calls) {
      expect(JSON.stringify(call[1])).not.toContain('prompt_cache_retention');
    }
    await h.dispose();
  });

  it.each([true, false])(
    'rechecks recovery after delivery changes pending to %s',
    async (pendingAfter) => {
      const h = harness();
      h.deps.agentInputCoordinatorHolder.isAutoResumePending.mockReturnValue(!pendingAfter);
      h.deps.broadcastToAllWindows.mockImplementation(() => {
        h.deps.agentInputCoordinatorHolder.isAutoResumePending.mockReturnValue(pendingAfter);
      });
      h.emit(event('error', { message: 'failed', reason: 'sdk_crash' }));
      expect(effects.fn('reserveTurnErrorPersistId')).toHaveBeenCalledTimes(pendingAfter ? 1 : 0);
      expect(effects.fn('onTurnErrorEvent')).toHaveBeenCalledTimes(pendingAfter ? 0 : 1);
      expect(effects.fn('releaseReservedTurnErrorPersistId')).toHaveBeenCalledTimes(
        pendingAfter ? 1 : 0,
      );
      expect(h.deps.autoResumeBookkeeping.stashSuppressedError).toHaveBeenCalledTimes(
        pendingAfter ? 1 : 0,
      );
      await h.dispose();
    },
  );

  it('holds the error row while a provider group switches computers instead of writing it', async () => {
    const h = harness();
    const stashProviderGroupHeldError = vi.fn(() => true);
    (h.deps as { stashProviderGroupHeldError?: unknown }).stashProviderGroupHeldError = stashProviderGroupHeldError;
    h.deps.agentInputCoordinatorHolder.getProviderGroupSwitchHoldId.mockReturnValue(3);
    const agentMeta = { uuid: 'failed-turn-uuid' };
    h.emit(event('error', { message: "You've hit your session limit", sdkError: 'rate_limit' }, { agentMeta } as Partial<AgentEvent>));
    expect(effects.fn('reserveTurnErrorPersistId')).not.toHaveBeenCalled();
    expect(effects.fn('onTurnErrorEvent')).not.toHaveBeenCalled();
    expect(stashProviderGroupHeldError).toHaveBeenCalledWith(
      'task',
      3,
      expect.objectContaining({ message: "You've hit your session limit" }),
      agentMeta,
    );
    expect(effects.fn('saveTurnStartedAtForDeferred')).toHaveBeenCalledTimes(1);
    await h.dispose();
  });

  it('writes a different error that arrives while a switch is held as usual', async () => {
    const h = harness();
    (h.deps as { stashProviderGroupHeldError?: unknown }).stashProviderGroupHeldError = vi.fn(() => false);
    h.deps.agentInputCoordinatorHolder.getProviderGroupSwitchHoldId.mockReturnValue(3);
    h.emit(event('error', { message: 'Something else broke', sdkError: 'api_error' }));
    expect(effects.fn('onTurnErrorEvent')).toHaveBeenCalledTimes(1);
    await h.dispose();
  });

  it('holds the Worker report to the Lead with the error row while a provider group switches computers', async () => {
    const h = harness();
    (h.deps as { stashProviderGroupHeldError?: unknown }).stashProviderGroupHeldError = vi.fn(() => true);
    const stashWorker = vi.fn();
    (h.deps as { stashProviderGroupHeldWorkerTerminal?: unknown }).stashProviderGroupHeldWorkerTerminal = stashWorker;
    h.deps.agentInputCoordinatorHolder.getProviderGroupSwitchHoldId.mockReturnValue(3);
    h.emit(event('error', { message: "You've hit your session limit", sdkError: 'rate_limit' }, { sessionTurnGeneration: 4 }));
    h.deps.autoResumeBookkeeping.consumeFailedTurnCompletionTail.mockReturnValue(true);
    h.emit(event('done', {}, { sessionTurnGeneration: 4 }));
    await microtasks();
    expect(stashWorker).toHaveBeenCalledOnce();
    expect(stashWorker).toHaveBeenCalledWith('task', 3, expect.objectContaining({
      status: 'error',
      diagnostic: "You've hit your session limit",
    }), null);
    expect(h.deps.orcaTeamServiceForEvents.handleWorkerTerminalTurn).not.toHaveBeenCalled();
    await h.dispose();
  });

  it('holds a failure that ends with only a done event during the switch instead of dropping it', async () => {
    const h = harness();
    const settleLaneTurn = vi.fn(async () => true);
    (h.deps as unknown as { botGroupChatServiceHolder: unknown }).botGroupChatServiceHolder = { settleLaneTurn };
    h.deps.agentInputCoordinatorHolder.getActiveInputClientId.mockReturnValue('bot-group:g1:turn:bot-a');
    const stashWorker = vi.fn();
    (h.deps as { stashProviderGroupHeldWorkerTerminal?: unknown }).stashProviderGroupHeldWorkerTerminal = stashWorker;
    h.deps.agentInputCoordinatorHolder.getProviderGroupSwitchHoldId.mockReturnValue(5);
    h.emit(event('done', { result: '' }));
    await microtasks();
    expect(stashWorker).toHaveBeenCalledWith('task', 5, expect.objectContaining({ status: 'done' }), expect.objectContaining({
      activeInputClientId: 'bot-group:g1:turn:bot-a', outcome: 'done',
    }));
    expect(settleLaneTurn).not.toHaveBeenCalled();
    expect(h.deps.orcaTeamServiceForEvents.handleWorkerTerminalTurn).not.toHaveBeenCalled();
    await h.dispose();
  });

  it('reports the Worker terminal to the Lead as usual when no switch is held', async () => {
    const h = harness();
    const stashWorker = vi.fn();
    (h.deps as { stashProviderGroupHeldWorkerTerminal?: unknown }).stashProviderGroupHeldWorkerTerminal = stashWorker;
    h.emit(event('error', { message: 'Something else broke', sdkError: 'api_error' }));
    await microtasks();
    expect(stashWorker).not.toHaveBeenCalled();
    expect(h.deps.orcaTeamServiceForEvents.handleWorkerTerminalTurn).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'task', status: 'error' }),
    );
    await h.dispose();
  });

  it('keeps deferred error and its paired done out of Orca terminal handling and preserves the failure seal', async () => {
    const h = harness();
    h.deps.agentInputCoordinatorHolder.isAutoResumeDeferred.mockReturnValue(true);
    effects.fn('consumeLastAssistantPersistId').mockReturnValueOnce('failed-row');
    effects.fn('consumeLastTopLevelAssistantPersistId').mockReturnValue('failed-row');
    h.emit(event('error', { reason: 'sdk_crash' }, { sessionTurnGeneration: 4 }));
    h.deps.autoResumeBookkeeping.consumeFailedTurnCompletionTail.mockReturnValue(true);
    h.emit(event('done', {}, { sessionTurnGeneration: 4 }));
    await microtasks();
    expect(effects.fn('markAssistantTurnFailed')).toHaveBeenCalledOnce();
    expect(effects.fn('markAssistantTurnCompleted')).not.toHaveBeenCalled();
    expect(h.deps.autoResumeBookkeeping.stashOrcaSuppressedTerminal).toHaveBeenCalledOnce();
    expect(h.deps.orcaTeamServiceForEvents.handleWorkerTerminalTurn).not.toHaveBeenCalled();
    expect(h.deps.orcaTeamServiceForEvents.noteWorkerProductTerminal).not.toHaveBeenCalled();
    expect(h.deps.onUnsuccessfulProductTurn).not.toHaveBeenCalled();
    await h.dispose();
  });

  it.each(['failed', 'interrupted'])(
    'seals a Codex %s done without a preceding error as failed',
    async (status) => {
      const h = harness();
      effects.fn('isSuccessfulCodexDoneEventData').mockReturnValue(false);
      effects.fn('consumeLastTopLevelAssistantPersistId').mockReturnValueOnce('failed-row');
      h.emit(event('done', { raw: { id: 'turn', status } }));
      expect(effects.fn('isSuccessfulCodexDoneEventData')).toHaveBeenCalledWith({
        raw: { id: 'turn', status },
      });
      expect(effects.fn('markAssistantTurnFailed')).toHaveBeenCalledWith('task', 'failed-row');
      expect(effects.fn('markAssistantTurnCompleted')).not.toHaveBeenCalled();
      await h.dispose();
    },
  );

  it.each(['claude-code', 'pi'] as const)(
    'does not seal a partial %s reply as successful when shutdown cancels its turn',
    async (source) => {
      const h = harness();
      h.emit(event('text', { text: 'Working on the remaining changes' }, { source }));
      effects.fn('consumeLastTopLevelAssistantPersistId').mockReturnValueOnce('partial-row');
      h.emit(event('done', { status: 'cancelled' }, { source }));
      expect(effects.fn('markAssistantTurnFailed')).toHaveBeenCalledWith('task', 'partial-row');
      expect(effects.fn('markAssistantTurnCompleted')).not.toHaveBeenCalled();
      expect(effects.fn('onTurnErrorEvent')).not.toHaveBeenCalled();
      await h.dispose();
    },
  );

  it.each([
    {
      label: 'ACP cancelled done without assistant text',
      source: undefined,
      data: { type: 'acp/prompt_end', status: 'cancelled', result: '', stopReason: 'cancelled' },
      expectedDiagnostic: 'Turn ended with status: cancelled',
    },
    {
      label: 'Claude is_error done',
      source: 'claude-code' as const,
      data: { is_error: true, result: '', message: 'Approval timed out' },
      expectedDiagnostic: 'Approval timed out',
    },
    {
      label: 'Codex interrupted raw status done',
      source: 'codex' as const,
      data: { raw: { id: 'turn-1', status: 'interrupted' } },
      expectedDiagnostic: 'Turn ended with status: interrupted',
    },
  ])('settles Orca Worker terminal as error on $label', async ({ source, data, expectedDiagnostic }) => {
    const h = harness();
    h.emit(event('done', data, source ? { source } : {}));
    await microtasks();
    expect(h.deps.orcaTeamServiceForEvents.handleWorkerTerminalTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'task',
        status: 'error',
        diagnostic: expectedDiagnostic,
      }),
    );
    await h.dispose();
  });

  it.each(['max_tokens', 'max_turn_requests'])('reports ACP %s as a Worker failure with partial output', async (stopReason) => {
    const h = harness();
    h.emit(event('done', {
      type: 'acp/prompt_end', status: 'completed', stopReason, result: 'partial',
    }, { source: undefined, sessionInstanceId: h.session.instanceId, sessionTurnGeneration: 0 }));
    await microtasks();
    expect(h.deps.onPluginTaskTerminal).toHaveBeenCalledWith('task', {
      instanceId: h.session.instanceId, generation: 0,
    }, 'completed', undefined, undefined);
    expect(h.deps.onSuccessfulProductTurn).toHaveBeenCalledTimes(1);
    expect(h.deps.onUnsuccessfulProductTurn).not.toHaveBeenCalled();
    expect(h.deps.orcaTeamServiceForEvents.handleWorkerTerminalTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'error', finalText: 'partial', diagnostic: `Turn ended with status: ${stopReason}`,
      }),
    );
    await h.dispose();
  });

  it('stashes unsuccessful done with error status when a provider group switch holds the Worker terminal', async () => {
    const h = harness();
    const stashWorker = vi.fn();
    (h.deps as { stashProviderGroupHeldWorkerTerminal?: unknown }).stashProviderGroupHeldWorkerTerminal = stashWorker;
    h.deps.agentInputCoordinatorHolder.getProviderGroupSwitchHoldId.mockReturnValue(7);
    h.emit(event('done', { type: 'acp/prompt_end', status: 'cancelled', result: '', stopReason: 'cancelled' }));
    await microtasks();
    expect(stashWorker).toHaveBeenCalledWith(
      'task',
      7,
      expect.objectContaining({
        status: 'error',
        diagnostic: 'Turn ended with status: cancelled',
      }),
      null,
    );
    expect(h.deps.orcaTeamServiceForEvents.handleWorkerTerminalTurn).not.toHaveBeenCalled();
    await h.dispose();
  });

  it.each(['claude-code', 'pi'] as const)(
    'keeps a normal %s reply eligible for the successful assistant seal',
    async (source) => {
      const h = harness();
      effects.fn('consumeLastTopLevelAssistantPersistId').mockReturnValueOnce('completed-row');
      h.emit(event('done', { status: 'completed' }, { source }));
      expect(effects.fn('markAssistantTurnCompleted')).toHaveBeenCalledWith('task', 'completed-row', undefined);
      expect(effects.fn('markAssistantTurnFailed')).not.toHaveBeenCalled();
      await h.dispose();
    },
  );

  it('passes the native fork anchor to the successful assistant seal after flushing tools', async () => {
    const h = harness();
    const nativeForkAnchor = {
      agentKind: 'codex',
      sdkSessionId: 'thread',
      kind: 'turn',
      id: 'turn',
    };
    effects.fn('consumeLastTopLevelAssistantPersistId').mockReturnValueOnce('completed-row');
    h.emit({ ...event('done'), agentMeta: { nativeForkAnchor } } as AgentEvent);
    expect(effects.fn('markAssistantTurnCompleted')).toHaveBeenCalledWith('task', 'completed-row', {
      nativeForkAnchor,
    });
    expect(effects.fn('markAssistantTurnFailed')).not.toHaveBeenCalled();
    ordered('flushOrphanToolResults', 'markAssistantTurnCompleted', 'resetTurnPersistState');
    await h.dispose();
  });

  it.each([true, false])(
    'carries remote-auth recovery classification through persistence (%s)',
    async (retry) => {
      const h = harness();
      h.deps.isRemoteAuthRetryErrorEvent.mockReturnValue(retry);
      h.emit(event('error', { message: 'auth expired', reason: 'sdk_crash' }));
      expect(effects.fn('reserveTurnErrorPersistId')).toHaveBeenCalledTimes(retry ? 0 : 1);
      expect(effects.fn('onTurnErrorEvent')).toHaveBeenCalledTimes(retry ? 0 : 1);
      expect(effects.fn('saveTurnStartedAtForDeferred')).toHaveBeenCalledTimes(retry ? 1 : 0);
      if (retry) ordered('saveTurnStartedAtForDeferred', 'resetTurnPersistState');
      await h.dispose();
    },
  );

  it.each([true, false])(
    'only counts foreground substantive output as retry progress (%s)',
    async (background) => {
      const h = harness();
      effects.fn('onToolUseEvent').mockImplementation(() => {
        effects.calls.push('tool');
        return 'tool-row';
      });
      h.deps.interruptedTurnAutoResumeGuard.noteProgress.mockImplementation(() => {
        effects.calls.push('progress');
        return true;
      });
      h.emit(
        event(
          'tool_use',
          { toolUseId: 'tool', toolName: 'read' },
          background ? { turnScope: 'background' } : {},
        ),
      );
      expect(h.deps.interruptedTurnAutoResumeGuard.noteProgress).toHaveBeenCalledTimes(
        background ? 0 : 1,
      );
      if (!background) ordered('progress', 'tool', 'broadcast');
      await h.dispose();
    },
  );

  it.each([
    ['pi', true, true, true],
    ['pi', false, true, false],
    ['pi', true, false, false],
    ['claude-code', true, true, false],
    ['codex', true, true, false],
  ] as const)('commits only Pi authoritative final text (%s, final=%s, full=%s)', async (source, isFinal, isFullText, flush) => {
    const h = harness();
    h.emit(event('status', { isRunning: true }, { source }));
    effects.calls.length = 0;
    h.emit(event('text', { text: 'complete reply', isFinal, isFullText }, { source }));
    expect(effects.fn('flushAssistantBlock')).toHaveBeenCalledTimes(flush ? 1 : 0);
    if (flush) {
      expect(effects.fn('onAssistantTextEvent').mock.invocationCallOrder[0])
        .toBeLessThan(effects.fn('flushAssistantBlock').mock.invocationCallOrder[0]);
      ordered('flushAssistantBlock', 'broadcast');
    }
    expect(effects.fn('markAssistantTurnCompleted')).not.toHaveBeenCalled();
    expect(effects.fn('resetTurnPersistState')).not.toHaveBeenCalled();
    expect(h.activity.isSessionInTurn('task')).toBe(true);
    if (flush) {
      effects.fn('consumeLastTopLevelAssistantPersistId').mockReturnValueOnce('assistant-row');
      h.emit(event('done', { status: 'completed', result: 'complete reply' }, { source }));
      expect(h.activity.isSessionInTurn('task')).toBe(false);
      expect(effects.fn('markAssistantTurnCompleted')).toHaveBeenCalledWith('task', 'assistant-row', undefined);
      expect(effects.fn('resetTurnPersistState')).toHaveBeenCalledOnce();
    }
    await h.dispose();
  });

  it('flushes assistant before foreground tool use, without flushing the current turn for background tools', async () => {
    const h = harness();
    effects.fn('onToolUseEvent').mockImplementation(() => {
      effects.calls.push('tool');
      return 'tool-row';
    });
    h.emit(event('text', { text: 'hello' }));
    effects.calls.length = 0;
    h.emit(event('tool_use', { toolUseId: 'tool', toolName: 'read' }));
    ordered('flushAssistantBlock', 'tool', 'broadcast');
    effects.fn('flushAssistantBlock').mockClear();
    h.emit(event('tool_use', { toolUseId: 'background' }, { turnScope: 'background' }));
    expect(effects.fn('flushAssistantBlock')).not.toHaveBeenCalled();
    expect(effects.fn('broadcast')).toHaveBeenLastCalledWith(
      'maker:event',
      expect.objectContaining({ persistId: 'tool-row' }),
    );
    await h.dispose();
  });

  it.each(['stale', 'cleared-background', 'turn-diff'] as const)(
    'drops %s before downstream state and delivery',
    async (kind) => {
      const h = harness();
      if (kind === 'stale') h.deps.isFencedStaleSessionTerminal.mockReturnValue(true);
      if (kind === 'cleared-background')
        effects.fn('backgroundTurnPredatesSessionClear').mockReturnValue(true);
      h.emit(
        kind === 'turn-diff'
          ? event('turn_diff')
          : event(
              'done',
              {},
              kind === 'cleared-background'
                ? { turnScope: 'background', backgroundTurnStartedAt: 1 }
                : {},
            ),
      );
      expect(effects.fn('broadcast')).not.toHaveBeenCalled();
      expect(h.deps.agentInputCoordinatorHolder.onTurnEvent).not.toHaveBeenCalled();
      expect(effects.fn('flushAssistantBlock')).not.toHaveBeenCalled();
      await h.dispose();
    },
  );

  it('broadcasts background status without starting or settling the product turn', async () => {
    const h = harness();
    h.emit(event('status', { isRunning: true }, { turnScope: 'background' }));
    h.emit(event('status', { isRunning: false }, { turnScope: 'background' }));
    expect(h.activity.isSessionInTurn('task')).toBe(false);
    expect(effects.fn('noteTurnStarted')).not.toHaveBeenCalled();
    expect(effects.fn('turn-drain')).not.toHaveBeenCalled();
    expect(effects.fn('broadcast')).toHaveBeenCalledTimes(2);
    await h.dispose();
  });

  it('keeps manual compact busy status out of the Worker turn lifecycle', async () => {
    const h = harness();
    h.deps.redactEventForRenderer.mockImplementation(value => value);
    try {
      const compact = event('status', { isRunning: true, manualCompact: true }, { source: 'codex' });
      h.emit(compact);
      await microtasks();
      expect(h.deps.broadcastToAllWindows).toHaveBeenCalledWith('maker:event', expect.objectContaining({
        event: expect.objectContaining({ type: 'status', data: expect.objectContaining({ isRunning: true }) }),
      }));
      expect(h.activity.isSessionInTurn('task')).toBe(false);
      expect(h.deps.orcaTeamServiceForEvents.handleWorkerTurnStarted).not.toHaveBeenCalled();
      h.emit(event('status', { isRunning: true }, { source: 'codex' }));
      await microtasks();
      expect(h.deps.orcaTeamServiceForEvents.handleWorkerTurnStarted).toHaveBeenCalledExactlyOnceWith('task');
    } finally { await h.dispose(); }
  });

  it('waits for accepted persistence and worker start while returning synchronously', async () => {
    const h = harness(),
      writes = deferred(),
      start = deferred();
    effects.fn('drainPersistQueue').mockReturnValue(writes.promise);
    h.deps.orcaTeamServiceForEvents.handleWorkerTurnStarted.mockReturnValue(start.promise);
    h.emit(event('status', { isRunning: true }));
    effects.calls.length = 0;
    expect(h.emit(event('done'))).toBeUndefined();
    ordered(
      'broadcast',
      'island',
      'goal',
      'git-end',
      'flushAssistantBlock',
      'persistCodexPlanOnDone',
      'turn-drain',
      'resetTurnPersistState',
    );
    expect(effects.fn('refreshSessionListPreview')).not.toHaveBeenCalled();
    expect(h.deps.orcaTeamServiceForEvents.handleWorkerTerminalTurn).not.toHaveBeenCalled();
    expect(h.deps.orcaTeamServiceForEvents.noteWorkerProductTerminal).toHaveBeenCalledWith({ owner: 'old-turn' });
    h.deps.orcaTeamServiceForEvents.captureWorkerTerminalTurn.mockReturnValue({
      owner: 'new-turn',
    });
    start.resolve();
    writes.resolve();
    await microtasks();
    expect(h.deps.orcaTeamServiceForEvents.handleWorkerTerminalTurn).toHaveBeenCalledWith(
      expect.objectContaining({ capture: { owner: 'old-turn' } }),
    );
    expect(effects.fn('refreshSessionListPreview')).toHaveBeenCalledOnce();
    expect(effects.fn('maybeGenerateSessionTaskSummary')).toHaveBeenCalledWith('task', {
      force: true,
    });
    await h.dispose();
  });

  it.each([
    ['local task still running a test command', null, 'work', [true, true]],
    ['local task that only left a dev server', null, 'service', [false, false]],
    ['SSH remote task', 'ssh-host', 'work', []],
  ] as const)(
    'refreshes background command work from the session snapshot: %s',
    async (_label, remoteHostId, backgroundCommandKind, expected) => {
      const h = harness();
      Object.defineProperty(h.session, 'remoteHostId', { value: remoteHostId });
      vi.spyOn(h.session, 'listBackgroundTasks').mockReturnValue([
        { taskId: 'bash-1', taskType: 'local_bash', backgroundCommandKind },
      ]);
      h.emit(event('status', { isRunning: true }));
      h.emit(event('agent_task_update', { provider: 'claude-code', taskId: 'bash-1', status: 'running' }));
      h.emit(event('done', { reason: 'completed' }));
      expect(effects.fn('noteClaudeSessionBackgroundCommandWork').mock.calls).toEqual(
        expected.map((hasWork) => ['task', hasWork]),
      );
      if (expected.length > 0) {
        const calls = effects.calls.filter(
          (name) => name === 'noteClaudeSessionBackgroundCommandWork' || name === 'noteClaudeSessionTurnState',
        );
        expect(calls.slice(-2)).toEqual([
          'noteClaudeSessionBackgroundCommandWork',
          'noteClaudeSessionTurnState',
        ]);
      }
      await h.dispose();
    },
  );

  it.each([
    [null, null], ['ssh-host', null], [null, 'remote-computer'], [null, 'share:example'],
  ])(
    'only records local Codex account snapshots (ssh=%s, device=%s)',
    async (remoteHostId, agentDeviceId) => {
      const h = harness();
      Object.defineProperty(h.session, 'remoteHostId', { value: remoteHostId });
      Object.defineProperty(h.session, 'agentDeviceId', { value: agentDeviceId });
      h.emit(event('account_usage', { remaining: 42 }));
      expect(effects.fn('recordCodexAccountUsageSnapshot')).toHaveBeenCalledTimes(
        remoteHostId || agentDeviceId ? 0 : 1,
      );
      if (!remoteHostId && !agentDeviceId) ordered('broadcast', 'recordCodexAccountUsageSnapshot');
      await h.dispose();
    },
  );
});

describe('plugin engine automatic compaction through the production event pipeline', () => {
  it('ignores background, stale and continuation snapshots from plugin prompt completion', async () => {
    const h = harness(undefined, 'acp');
    const data = { type: 'acp/prompt_end', status: 'completed', stopReason: 'end_turn',
      contextSnapshot: { contextTokens: 0, contextWindow: 4096 } };
    const stamp = { source: undefined, sessionInstanceId: h.session.instanceId, sessionTurnGeneration: h.session.getTurnGeneration() };
    try {
      for (const scope of [{ turnScope: 'background' as const }, { sessionInstanceId: 'old' },
        { sessionTurnGeneration: -1 }, { turnContinuationId: 1 }]) {
        h.emit(event('done', data, { ...stamp, ...scope }));
      }
      expect(effects.fn('recordSessionContextSnapshot')).not.toHaveBeenCalled();
      handleSessionEvent(h.dependencies, h.session, event('done', data, stamp), () => false);
      expect(effects.fn('recordSessionContextSnapshot')).not.toHaveBeenCalled();
      h.emit(event('done', data, stamp));
      expect(effects.fn('recordSessionContextSnapshot')).toHaveBeenCalledExactlyOnceWith('task', 0, 4096);
    } finally {
      await h.dispose();
    }
  });
  it('persists a plugin engine terminal error context snapshot', async () => {
    const h = harness(undefined, 'acp');
    const data = {
      type: 'acp/prompt_end', status: 'failed', reason: 'context-overflow', isTerminal: true,
      message: 'ACP session/prompt failed (-32603): input token overflow',
      contextSnapshot: { contextTokens: 1_110_505, contextWindow: 1_048_576 },
    };
    const stamp = { source: undefined, sessionInstanceId: h.session.instanceId, sessionTurnGeneration: h.session.getTurnGeneration() };
    try {
      for (const scope of [{ turnScope: 'background' as const }, { sessionInstanceId: 'old' },
        { sessionTurnGeneration: -1 }, { turnContinuationId: 1 }]) {
        h.emit(event('error', data, { ...stamp, ...scope }));
      }
      expect(effects.fn('recordSessionContextSnapshot')).not.toHaveBeenCalled();
      handleSessionEvent(h.dependencies, h.session, event('error', data, stamp), () => false);
      expect(effects.fn('recordSessionContextSnapshot')).not.toHaveBeenCalled();
      h.emit(event('error', data, stamp));
      expect(effects.fn('recordSessionContextSnapshot')).toHaveBeenCalledExactlyOnceWith('task', 1_110_505, 1_048_576);
    } finally {
      await h.dispose();
    }
  });

  it('forwards the divider the agent\'s own compaction produces mid-turn without settling the turn', async () => {
    const lines = new Set<(line: string) => void>();
    const prompts: Array<(result: Record<string, unknown>) => void> = [];
    const toClient = (message: Record<string, unknown>) => {
      for (const listener of [...lines]) listener(JSON.stringify({ jsonrpc: '2.0', ...message }));
    };
    const reply = (method: string, id: unknown): void => {
      if (method === 'initialize') toClient({ id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
      else if (method === 'session/new') toClient({ id, result: { sessionId: 'agy-1', configOptions: [] } });
      else if (method === 'session/prompt') prompts.push((result) => toClient({ id, result }));
      else toClient({ id, error: { code: -32601, message: 'Method not found' } });
    };
    const transport: AcpLineTransport = {
      write(line) {
        const message = JSON.parse(line) as { id?: unknown; method?: string };
        if (message.id !== undefined && message.method) queueMicrotask(() => reply(message.method!, message.id));
      },
      onLine(listener) { lines.add(listener); return () => lines.delete(listener); },
      onClose() { return () => {}; },
      async close() {},
    };
    const agentUpdate = (update: Record<string, unknown>) =>
      toClient({ method: 'session/update', params: { sessionId: 'agy-1', update } });
    const acp = await openAcpSession({ transport, cwd: '/unused', clientInfo: { name: 'cindy', version: 'test' } });
    const h = harness(acp as unknown as AgentSessionHandle, 'acp');
    h.deps.redactEventForRenderer.mockImplementation(value => value);
    const { sqlite, db, writes } = captureContextWrites();
    const off = h.session.onEvent(value => h.emit(value));
    const forwarded = () => h.deps.broadcastToAllWindows.mock.calls
      .filter(([channel]) => channel === 'maker:event')
      .map(([, payload]) => (payload as { event: AgentEvent }).event);
    try {
      await h.session.send('refactor the parser');
      await vi.waitFor(() => expect(prompts).toHaveLength(1));
      agentUpdate({ sessionUpdate: 'usage_update', used: 486_723, size: 1_048_576 });
      agentUpdate({ sessionUpdate: 'usage_update', used: 45_177, size: 1_048_576 });
      await vi.waitFor(() => expect(forwarded().some(value => value.type === 'compact_boundary')).toBe(true));
      const boundary = forwarded().find(value => value.type === 'compact_boundary')!;
      expect(boundary.data).toEqual({
        boundaryId: expect.stringMatching(/^acp-compact:/),
        trigger: 'auto',
        preTokens: 486_723,
        postTokens: 45_177,
      });
      expect(boundary.turnScope).toBeUndefined();
      expect(h.deps.wireNoteMemory.compact).toHaveBeenCalledWith('task');
      expect(h.activity.isSessionInTurn('task')).toBe(true);
      expect(h.deps.onSuccessfulProductTurn).not.toHaveBeenCalled();
      expect(forwarded().some(value => value.type === 'done')).toBe(false);

      expect(writes).toHaveLength(0);
      prompts[0]!({ stopReason: 'end_turn' });
      await vi.waitFor(() => expect(forwarded().filter(value => value.type === 'done')).toHaveLength(1));
      await microtasks();
      expect(h.deps.onSuccessfulProductTurn).toHaveBeenCalledTimes(1);
      expect(forwarded().filter(value => value.type === 'compact_boundary')).toHaveLength(1);
      expect(writes).toHaveLength(1);
      await Promise.all(writes);
      const reopened = new Database(sqlite.serialize());
      try {
        expect(reopened.prepare('SELECT context_tokens, context_window, context_window_runtime FROM sessions').get()).toEqual({
          context_tokens: 45_177, context_window: 1_048_576, context_window_runtime: 1_048_576,
        });
      } finally { reopened.close(); }
    } finally {
      await Promise.all(writes);
      clearCurrentDbClient(db);
      sqlite.close();
      off();
      await h.dispose();
    }
  });
});

describe('provider turn observer on real Session.send', () => {
  function observerDeps() {
    return {
      log: { debug: vi.fn() },
      providerTurnLeaseId: (id: string, turn: number) => `${id}:${turn}`,
      silentStopTurnLeaseGate: {
        supersede: vi.fn(),
        supersedeOwnedBy: vi.fn(),
        schedule: vi.fn(() => true),
      },
      sessionTurnLeaseTracker: {
        markTurnStarted: vi.fn(async () => {
          effects.calls.push('lease-start');
        }),
        markTurnEnded: vi.fn(async () => {}),
      },
    };
  }
  it('awaits channel output attachment for direct sends and releases an undispatched turn', async () => {
    const h = harness();
    const phases: string[] = [];
    const dispose = installSessionTurnObserver(observerDeps(), h.session);
    const unsubscribe = onChannelTurn(async (session, phase) => {
      expect(session).toBe(h.session);
      await Promise.resolve();
      phases.push(phase);
    });
    try {
      await expect(h.session.send('peer message', { beforeProviderStart: async () => {
        expect(phases).toEqual(['starting']);
        throw new Error('cancel before dispatch');
      } })).rejects.toThrow('cancel before dispatch');
      expect(phases).toEqual(['starting', 'undispatched']);
      expect(h.handle.send).not.toHaveBeenCalled();
      await h.session.send('automatic task');
      expect(phases).toEqual(['starting', 'undispatched', 'starting']);
      expect(h.handle.send).toHaveBeenCalledOnce();
    } finally { unsubscribe(); dispose(); await h.dispose(); }
  });

  it.each([
    [undefined, 'provider-wake-local', true],
    [{ kind: 'user' as const, surface: 'im' as const }, 'provider-wake', false],
    [{ kind: 'scheduler' as const, scheduleId: 'hook:slack', surface: 'im' as const }, 'provider-wake', false],
  ])('inherits the dispatched origin %j when announcing a harness wake-up', async (origin, expectedSource, zeroOutput) => {
    const pushed: Array<AgentEvent | null> = [];
    let wake: (() => void) | null = null;
    let running = false;
    const handle = {
      id: 'provider', agentKind: 'claude-code', model: 'test-model',
      send: vi.fn(async () => { running = true; }),
      close: vi.fn(async () => { pushed.push(null); wake?.(); }),
      isTurnRunning: () => running,
      setInteractionResolver: vi.fn(),
      async *events() {
        for (;;) {
          while (pushed.length === 0) await new Promise<void>((resolve) => { wake = resolve; });
          const next = pushed.shift()!;
          if (next === null) return;
          yield next;
        }
      },
    } as unknown as AgentSessionHandle;
    const log = { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(),
      child: () => log };
    const session = new Session({ id: 'wake-task', agentKind: 'claude-code', workDir: '/unused', handle,
      capabilities: {} as never, logger: log, turnStallMs: 0 });
    const emit = async (value: AgentEvent) => {
      running = value.type !== 'done';
      pushed.push(value);
      wake?.();
      await vi.waitFor(() => expect(pushed).toHaveLength(0));
      await microtasks();
    };
    const order: string[] = [];
    const dispose = installSessionTurnObserver({ ...observerDeps(), onProviderInitiatedTurn: (target, generation) => {
      expect(target).toBe(session);
      expect(generation).toBe(session.getTurnGeneration());
      order.push('recovery-boundary');
    } }, session);
    const unsubscribe = onChannelTurn((target, phase, source) => {
      if (target === session) order.push(`${phase}:${source ?? 'none'}`);
    });
    const off = session.onEvent((value) => order.push(value.type));
    try {
      await session.send('launch background work', { origin });
      await emit(event('text', { text: 'launched agents' }));
      await emit(event('done'));
      await emit(zeroOutput
        ? event('status', { isRunning: true, providerInitiatedTurn: true }, { source: 'claude-code' })
        : event('text', { text: 'agent result' }));
      await emit(event('done'));
      expect(order).toEqual(['starting:none', 'text', 'done', 'recovery-boundary', `starting:${expectedSource}`, zeroOutput ? 'status' : 'text', 'done']);
    } finally { off(); unsubscribe(); dispose(); await session.close(); }
  });

  it('channel attachment failure does not block task execution', async () => {
    const h = harness();
    const dispose = installSessionTurnObserver(observerDeps(), h.session);
    const unsubscribe = onChannelTurn(() => { throw new Error('channel unavailable'); });
    try {
      await h.session.send('automatic task');
      expect(h.handle.send).toHaveBeenCalledOnce();
    } finally { unsubscribe(); dispose(); await h.dispose(); }
  });

  it('awaits llama.cpp readiness on an existing task before dispatch and propagates startup failure', async () => {
    const h = harness();
    const gate = deferred();
    effects.fn('getSessionProvider').mockReturnValue('cindy-local-llamacpp');
    const ready = effects.fn('ensureManagedOllamaReadyForSession').mockImplementation(() => gate.promise);
    const dispose = installSessionTurnObserver(observerDeps(), h.session);
    try {
      const sending = h.session.send('continue existing task');
      await vi.waitFor(() => expect(ready).toHaveBeenCalledOnce());
      expect(h.handle.send).not.toHaveBeenCalled();
      gate.resolve();
      await sending;
      expect(ready).toHaveBeenCalledWith({ providerId: 'cindy-local-llamacpp', onlyIfStopped: true, signal: expect.any(AbortSignal) });
      expect(h.handle.send).toHaveBeenCalledOnce();
      h.emit(event('done', {}));
      ready.mockRejectedValue(new Error('NOT_INSTALLED'));
      await expect(h.session.send('next turn')).rejects.toThrow('NOT_INSTALLED');
      expect(h.handle.send).toHaveBeenCalledOnce();
    } finally {
      gate.resolve();
      dispose();
      await h.dispose();
    }
  });

  it.each(['stop', 'pending', 'external'] as const)('cancels Ollama readiness via %s and permits another send', async (cancel) => {
    const h = harness();
    h.handle.abort = vi.fn(async () => undefined);
    const deps = observerDeps();
    const entered = deferred();
    const release = deferred();
    const external = new AbortController();
    const beforeProviderStart = vi.fn();
    const onAccepted = vi.fn();
    let readinessSignal: AbortSignal | undefined;
    effects.fn('getSessionProvider').mockReturnValue('cindy-local-ollama');
    const ready = effects.fn('ensureManagedOllamaReadyForSession').mockImplementationOnce(
      async (opts: { signal?: AbortSignal }) => {
        readinessSignal = opts.signal;
        entered.resolve();
        await new Promise<void>((resolve, reject) => {
          release.promise.then(resolve);
          opts.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      },
    );
    const phases: string[] = [];
    const unsubscribe = onChannelTurn((_session, phase) => { phases.push(phase); });
    const dispose = installSessionTurnObserver(deps, h.session);
    const sending = h.session.send('cold start', { signal: external.signal, beforeProviderStart, onAccepted });
    try {
      await entered.promise;
      expect(readinessSignal).toBeInstanceOf(AbortSignal);
      if (cancel === 'stop') await h.session.abort();
      else if (cancel === 'pending') expect(h.session.cancelPendingSend()).toBe(true);
      else external.abort();
      await expect(sending).resolves.toEqual({ accepted: false, reason: 'cancelled-before-dispatch' });
      expect(readinessSignal?.aborted).toBe(true);
      expect(h.handle.send).not.toHaveBeenCalled();
      expect(beforeProviderStart).not.toHaveBeenCalled();
      expect(onAccepted).not.toHaveBeenCalled();
      expect(deps.sessionTurnLeaseTracker.markTurnStarted).not.toHaveBeenCalled();
      expect(phases).toEqual([]);
      expect(h.session.isTurnRunning()).toBe(false);
      await expect(h.session.send('retry')).resolves.toEqual({ accepted: true });
      expect(ready).toHaveBeenCalledTimes(2);
      expect(h.handle.send).toHaveBeenCalledOnce();
      expect(deps.sessionTurnLeaseTracker.markTurnStarted).toHaveBeenCalledOnce();
      expect(phases).toEqual(['starting']);
    } finally {
      release.resolve();
      await sending.catch(() => undefined);
      unsubscribe();
      dispose();
      await h.dispose();
    }
  });

  it('holds the send reservation while waiting for the local project boundary', async () => {
    const harnessState = harness();
    const gate = deferred();
    const onAccepted = vi.fn();
    const beforeLocalProviderStart = vi.fn(async (session: Session) => {
      expect(session.isTurnRunning()).toBe(true);
      await gate.promise;
      effects.calls.push('project-ready');
    });
    const dispose = installSessionTurnObserver(
      { ...observerDeps(), beforeLocalProviderStart }, harnessState.session,
    );
    const sending = harnessState.session.send('test', { onAccepted });
    try {
      await microtasks();
      expect(beforeLocalProviderStart).toHaveBeenCalledWith(harnessState.session);
      expect(harnessState.session.isTurnRunning()).toBe(true);
      expect(onAccepted).not.toHaveBeenCalled();
      expect(harnessState.handle.send).not.toHaveBeenCalled();
      expect(effects.fn('verdictForModelRoute')).not.toHaveBeenCalled();
      gate.resolve();
      await sending;
      ordered('project-ready', 'lease-start');
      expect(effects.fn('verdictForModelRoute')).toHaveBeenCalledOnce();
      expect(onAccepted).toHaveBeenCalledOnce();
      expect(harnessState.handle.send).toHaveBeenCalledOnce();
    } finally {
      gate.resolve();
      await sending;
      dispose();
      await harnessState.dispose();
    }
  });

  it('rejects unavailable local projects before persistence, lease and provider dispatch', async () => {
    const harnessState = harness();
    const deps = observerDeps();
    const onAccepted = vi.fn();
    const beforeLocalProviderStart = vi.fn(async () => {
      throw new Error('project unavailable');
    });
    const dispose = installSessionTurnObserver(
      { ...deps, beforeLocalProviderStart }, harnessState.session,
    );
    try {
      await expect(harnessState.session.send('test', { onAccepted })).rejects.toThrow('project unavailable');
      expect(beforeLocalProviderStart).toHaveBeenCalledOnce();
      expect(onAccepted).not.toHaveBeenCalled();
      expect(deps.sessionTurnLeaseTracker.markTurnStarted).not.toHaveBeenCalled();
      expect(harnessState.handle.send).not.toHaveBeenCalled();
      expect(harnessState.session.isTurnRunning()).toBe(false);
    } finally {
      dispose();
      await harnessState.dispose();
    }
  });

  it('does not apply the local project boundary to a remote session', async () => {
    const harnessState = harness();
    Object.defineProperty(harnessState.session, 'remoteHostId', { value: 'ssh-host' });
    effects.fn('getSessionProvider').mockReturnValue('cindy-local-llamacpp');
    const beforeLocalProviderStart = vi.fn(async () => {});
    const dispose = installSessionTurnObserver(
      { ...observerDeps(), beforeLocalProviderStart }, harnessState.session,
    );
    try {
      await harnessState.session.send('test');
      expect(beforeLocalProviderStart).not.toHaveBeenCalled();
      expect(effects.fn('ensureManagedOllamaReadyForSession')).not.toHaveBeenCalled();
      expect(harnessState.handle.send).toHaveBeenCalledOnce();
    } finally {
      dispose();
      await harnessState.dispose();
    }
  });

  it.each(['reject', 'reroute'] as const)(
    'stops a paid-model %s before lease and provider dispatch',
    async (kind) => {
      const h = harness(),
        deps = observerDeps();
      effects
        .fn('verdictForModelRoute')
        .mockResolvedValue({ kind, reason: 'payment-required', providerId: 'other' });
      const dispose = installSessionTurnObserver(deps, h.session);
      await expect(h.session.send('test')).rejects.toThrow(
        kind === 'reject' ? 'requires paid access' : 'must switch',
      );
      expect(deps.sessionTurnLeaseTracker.markTurnStarted).not.toHaveBeenCalled();
      expect(h.handle.send).not.toHaveBeenCalled();
      dispose();
      await h.dispose();
    },
  );
  it('waits for permission and lease before dispatch, and tears down the owned lease', async () => {
    const h = harness(),
      deps = observerDeps(),
      permission = deferred();
    effects.fn('verdictForModelRoute').mockImplementation(async () => {
      await permission.promise;
      effects.calls.push('permission');
      return { kind: 'pass' };
    });
    vi.mocked(h.handle.send).mockImplementation(async () => {
      effects.calls.push('provider-send');
    });
    const dispose = installSessionTurnObserver(deps, h.session);
    const sending = h.session.send('test');
    await microtasks();
    expect(h.handle.send).not.toHaveBeenCalled();
    permission.resolve();
    await sending;
    ordered('permission', 'lease-start', 'provider-send');
    dispose();
    expect(deps.silentStopTurnLeaseGate.supersedeOwnedBy).toHaveBeenCalledWith(
      'task',
      `${h.session.instanceId}:`,
    );
    await h.dispose();
  });
  it.each(['local', 'remote', 'unowned'] as const)('holds idle closure only for a scheduled Host continuation: %s', async (owner) => {
    const terminal = deferred(), closed = deferred(), deps = observerDeps();
    const log = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return this; } };
    const handle = {
      id: 'provider', agentKind: 'pi', model: 'test-model',
      send: vi.fn(async () => {}), close: vi.fn(async () => { closed.resolve(); }),
      isTurnRunning: () => false, setInteractionResolver() {},
      async *events() {
        await terminal.promise;
        yield { type: 'done', source: 'pi', data: { status: 'completed', silentStop: true } } as AgentEvent;
        await closed.promise;
      },
    } as unknown as AgentSessionHandle;
    const session = new Session({ id: 'task', agentKind: 'pi', workDir: '/unused', handle,
      capabilities: {} as never, logger: log, turnStallMs: 0 });
    if (owner === 'remote') Object.defineProperty(session, 'remoteHostId', { value: 'ssh-host' });
    const dispose = owner === 'unowned' ? () => {} : installSessionTurnObserver(deps, session);
    const seen: AgentEvent[] = [];
    session.onEvent(event => seen.push(event));
    await session.send('work');
    terminal.resolve();
    await vi.waitFor(() => expect(seen.some(event => event.type === 'done')).toBe(true));
    expect(deps.silentStopTurnLeaseGate.schedule).toHaveBeenCalledTimes(owner === 'local' ? 1 : 0);
    expect(await session.closeIfIdle()).toBe(owner !== 'local');
    dispose();
    if (owner === 'local') expect(await session.closeIfIdle()).toBe(true);
    expect(handle.close).toHaveBeenCalledOnce();
    expect(handle.send).toHaveBeenCalledOnce();
  });

  it('stops a removed explicit account before lease and provider dispatch', async () => {
    const h = harness(), deps = observerDeps();
    effects.fn('getSessionProvider').mockReturnValue('deleted-account');
    effects.fn('verdictForModelRoute').mockResolvedValue({ kind: 'reject', reason: 'explicit-source-unavailable' });
    const dispose = installSessionTurnObserver(deps, h.session);
    try {
      await expect(h.session.send('test')).rejects.toThrow('deleted-account');
      expect(deps.sessionTurnLeaseTracker.markTurnStarted).not.toHaveBeenCalled();
      expect(h.handle.send).not.toHaveBeenCalled();
    } finally { dispose(); await h.dispose(); }
  });
  it('leaves remote provider admission and leases to the remote host', async () => {
    const h = harness(),
      deps = observerDeps();
    Object.defineProperty(h.session, 'remoteHostId', { value: 'ssh-host' });
    const dispose = installSessionTurnObserver(deps, h.session);
    await h.session.send('remote');
    expect(effects.fn('verdictForModelRoute')).not.toHaveBeenCalled();
    expect(deps.sessionTurnLeaseTracker.markTurnStarted).not.toHaveBeenCalled();
    expect(h.handle.send).toHaveBeenCalledOnce();
    dispose();
    await h.dispose();
  });
});

describe('usage through the production event pipeline', () => {
  it.each(['local', 'device', 'ssh'])('reports a settled ACP turn to enterprise usage only locally (%s)', async location => {
    const h = harness(undefined, 'acp');
    if (location === 'device') Object.defineProperty(h.session, 'agentDeviceId', { value: 'device-2' });
    if (location === 'ssh') Object.defineProperty(h.session, 'remoteHostId', { value: 'remote' });
    const providerId = 'acp-plugin:_root__cindy-antigravity-acp:agy';
    effects.fn('getSessionProvider').mockReturnValue(providerId);
    const record = vi.fn();
    installCompanyUsageCapture(() => record);
    installExecutionReporting({
      direct: (id, kind) => id === providerId && kind === 'acp',
      available: () => true, challenge: () => null, issue: async () => null, redeem: async () => undefined,
    });
    try {
      h.emit(event('status', { isRunning: true }, { sessionTurnGeneration: 3 }));
      const receipt = event('done', { type: 'acp/prompt_end', usageModel: 'gemini-4-neon-xhigh',
        usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 10, cacheCreationTokens: 0 },
      }, { sessionTurnGeneration: 3 });
      h.emit(receipt);
      h.emit(receipt);
      await microtasks();
      if (location === 'local') {
        expect(record).toHaveBeenCalledExactlyOnceWith([{ model: 'gemini-4-neon-xhigh', input: 100, output: 20, cacheRead: 10, cacheWrite: 0 }]);
        expect(effects.fn('recordModelTurnUsage')).toHaveBeenCalledWith(expect.objectContaining({ providerId }));
      } else {
        expect(record).not.toHaveBeenCalled();
      }
    } finally {
      installCompanyUsageCapture(() => undefined);
      installExecutionReporting(undefined);
      await h.dispose();
    }
  });

  it.each([null, 'device-2'])('settles reported ACP tokens and distinguishes zero from missing usage (device: %s)', async (agentDeviceId) => {
    const h = harness(undefined, 'acp');
    Object.defineProperty(h.session, 'agentDeviceId', { value: agentDeviceId });
    const done = { type: 'done', sessionTurnGeneration: 1, data: {
      type: 'acp/prompt_end', status: 'completed', usageModel: 'original-model',
      usagePrice: { currency: 'USD', inputPerMtok: 2, outputPerMtok: 4, cacheReadPerMtok: 1 },
      usage: { inputTokens: 2161, outputTokens: 15, cacheReadTokens: 9459, cacheCreationTokens: 0 },
    } } satisfies AgentEvent;
    try {
      h.emit(done);
      h.emit({ ...done, data: { ...done.data } });
      h.emit({ ...done, sessionTurnGeneration: 2, data: { type: 'acp/prompt_end', status: 'completed' } });
      await vi.advanceTimersByTimeAsync(0);
      expect(effects.fn('recordModelTurnUsage')).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        agentKind: 'acp', model: 'original-model', sessionId: 'task',
        attribution: agentDeviceId ? undefined : expect.objectContaining({
          provider: 'plugin:other', harness: 'plugin:other', billingSource: 'unknown',
        }),
        money: expect.objectContaining({ kind: 'value-estimate', currency: 'USD', amount: expect.closeTo(0.013841, 10) }),
        inputTokensDelta: 2161, outputTokensDelta: 15, cacheReadTokensDelta: 9459, cacheCreateTokensDelta: 0,
      }));
      expect(effects.fn('rebroadcastTodaySpend').mock.invocationCallOrder[0])
        .toBeGreaterThan(effects.fn('recordModelTurnUsage').mock.invocationCallOrder[0]);
      h.emit({ ...done, sessionTurnGeneration: 3, data: { ...done.data, usage: {
        inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0,
      } } });
      expect(effects.fn('recordSessionTurnTokens')).toHaveBeenCalledExactlyOnceWith('task', 11635);
      expect(effects.fn('recordModelTurnUsage')).toHaveBeenCalledTimes(2);
      expect(effects.fn('recordModelTurnUsage')).toHaveBeenLastCalledWith(expect.objectContaining({
        money: expect.objectContaining({ amount: 0, kind: 'value-estimate' }),
        inputTokensDelta: 0, outputTokensDelta: 0, cacheReadTokensDelta: 0, cacheCreateTokensDelta: 0,
      }));
      h.emit({ ...done, sessionTurnGeneration: 4, data: { ...done.data, usage: { ...done.data.usage, cacheCreationTokens: 5 } } });
      expect(effects.fn('recordModelTurnUsage')).toHaveBeenLastCalledWith(expect.objectContaining({ money: undefined, cacheCreateTokensDelta: 5 }));
      h.emit({ ...done, sessionTurnGeneration: 5, data: { ...done.data,
        usagePrice: { currency: 'USD', inputPerMtok: 0, outputPerMtok: 0, cacheReadPerMtok: 0 } } });
      expect(effects.fn('recordModelTurnUsage')).toHaveBeenLastCalledWith(expect.objectContaining({
        money: expect.objectContaining({ amount: 0, kind: 'value-estimate' }), cacheReadTokensDelta: 9459,
      }));
      h.emit({ ...done, sessionTurnGeneration: 6, data: { ...done.data,
        usagePrice: { currency: 'USD', inputPerMtok: 2, outputPerMtok: 4 } } });
      expect(effects.fn('recordModelTurnUsage')).toHaveBeenLastCalledWith(expect.objectContaining({
        money: undefined, cacheReadTokensDelta: 9459,
      }));
      const error = { ...done, type: 'error', sessionTurnGeneration: 7, data: {
        type: 'acp/prompt_end', usage: done.data.usage, usageModel: done.data.usageModel, usagePrice: done.data.usagePrice,
        isTerminal: true, message: 'Verification failed', reason: 'acp-auth-required',
      } } satisfies AgentEvent;
      h.emit(error);
      expect(effects.fn('recordModelTurnUsage')).toHaveBeenCalledTimes(6);
      h.emit({ ...done, sessionTurnGeneration: 7 });
      expect(effects.fn('recordModelTurnUsage')).toHaveBeenCalledTimes(6);
      expect(effects.fn('recordModelTurnUsage')).toHaveBeenLastCalledWith(expect.objectContaining({
        money: expect.objectContaining({ currency: 'USD', amount: expect.closeTo(0.013841, 10) }),
        model: 'original-model', inputTokensDelta: 2161, cacheReadTokensDelta: 9459,
      }));
      const usage = { inputTokens: 1, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 };
      const resumed = { ...done, sessionTurnGeneration: 8, data: { type: 'acp/prompt_end',
        usage: { ...usage, inputTokens: 2 }, usageModel: 'first', usageParts: [
          { usage, usageModel: 'first', usagePrice: { currency: 'USD', inputPerMtok: 2 } },
          { usage, usageModel: 'second', usagePrice: { currency: 'CNY', inputPerMtok: 7 } },
        ],
      } } satisfies AgentEvent;
      h.emit(resumed);
      h.emit(resumed);
      const writes = effects.fn('recordModelTurnUsage');
      expect(writes).toHaveBeenCalledTimes(8);
      expect(writes).toHaveBeenNthCalledWith(7, expect.objectContaining({
        model: 'first', inputTokensDelta: 1, money: expect.objectContaining({ amount: 0.000002, currency: 'USD' }),
      }));
      expect(writes).toHaveBeenNthCalledWith(8, expect.objectContaining({
        model: 'second', inputTokensDelta: 1, money: expect.objectContaining({ amount: 0.000007, currency: 'CNY' }),
      }));
      const threePart = { ...done, sessionTurnGeneration: 9, data: { type: 'acp/prompt_end',
        usage: { ...usage, inputTokens: 3 }, usageModel: 'first', usageParts: [
          { usage, usageModel: 'first', usagePrice: { currency: 'USD', inputPerMtok: 2 } },
          { usage, usageModel: 'second', usagePrice: { currency: 'USD', inputPerMtok: 4 } },
          { usage, usageModel: 'third', usagePrice: { currency: 'USD', inputPerMtok: 6 } },
        ],
      } } satisfies AgentEvent;
      h.emit(threePart);
      expect(writes).toHaveBeenCalledTimes(11);
      h.emit({
        type: 'account_usage',
        turnScope: 'background',
        sessionTurnGeneration: 9,
        data: {
          type: 'acp/compact_usage',
          usageModel: 'original-model',
          usagePrice: { currency: 'USD', inputPerMtok: 2, outputPerMtok: 4, cacheReadPerMtok: 1 },
          usage: { inputTokens: 900, outputTokens: 600, cacheReadTokens: 0, cacheCreationTokens: 0 },
        },
      });
      expect(writes).toHaveBeenCalledTimes(12);
      expect(writes).toHaveBeenLastCalledWith(expect.objectContaining({
        agentKind: 'acp', model: 'original-model', inputTokensDelta: 900, outputTokensDelta: 600,
      }));
      h.emit({ ...done, sessionTurnGeneration: 10 });
      expect(writes).toHaveBeenCalledTimes(13);
      expect(effects.fn('recordSessionTurnTokens').mock.calls).toEqual([
        ['task', 11635], ['task', 11640], ['task', 11635], ['task', 11635], ['task', 11635],
        ['task', 2], ['task', 3], ['task', 1500], ['task', 11635],
      ]);
    } finally {
      await h.dispose();
    }
  });

  it('records maxRequestInputTokens for reliable Codex segments', async () => {
    const h = harness();
    pricing(false);
    h.emit(event('done', {
      usage: {
        promptTokens: 300_000,
        completionTokens: 20_000,
        cachedTokens: 0,
        segments: [
          { id: 'c1', model: 'test-model', inputTokens: 140_000, outputTokens: 10_000, cacheReadTokens: 0, cacheCreateTokens: 0 },
          { id: 'c2', model: 'test-model', inputTokens: 160_000, outputTokens: 10_000, cacheReadTokens: 0, cacheCreateTokens: 0 },
        ],
      },
    }));
    await microtasks();
    expect(effects.fn('recordSchedulerTurnCost')).toHaveBeenCalledWith(expect.objectContaining({
      turnUsageDetails: expect.objectContaining({ maxRequestInputTokens: 160_000 }),
    }));
    await h.dispose();
  });

  it('prices complete-segment Claude subscription turns when a flat subagent model has no observed segments', async () => {
    const h = harness();
    effects.fn('getSessionProvider').mockReturnValue('anthropic');
    effects.fn('consumeLastAssistantPersistId').mockReturnValue('assistant-row');
    effects.fn('getActiveCatalog').mockReturnValue(BUNDLED_CATALOG);
    effects.fn('getReferenceModelPricing').mockReturnValue({
      anthropic: {
        'claude-opus-5-5\u0000claude-code': {
          providerId: 'anthropic', modelId: 'claude-opus-5-5', currency: 'USD', source: 'subscription-reference', approximate: true,
          inputPerMtok: 4, outputPerMtok: 20, cacheReadPerMtok: 0.2, cacheCreatePerMtok: 5,
        },
        'claude-sonnet-5-5\u0000claude-code': {
          providerId: 'anthropic', modelId: 'claude-sonnet-5-5', currency: 'USD', source: 'subscription-reference', approximate: true,
          inputPerMtok: 2, outputPerMtok: 10, cacheReadPerMtok: 0.1, cacheCreatePerMtok: 2.5,
        },
      },
    });
    effects.fn('getCodexProviderSubscriptionValuePrice').mockImplementation(
      (_provider: string, model: string, catalog: Record<string, Record<string, unknown>> | undefined) =>
        catalog?.anthropic?.[`${model}\u0000claude-code`],
    );
    h.emit(event('status', { isRunning: true }, { source: 'claude-code' }));
    h.emit(event('done', {
      modelUsageCumulativeStartsAtZero: true,
      modelUsage: {
        'claude-opus-5-5': { inputTokens: 100_000, outputTokens: 0, costUSD: 0.4 },
        'claude-sonnet-5-5': { inputTokens: 50_000, outputTokens: 0, costUSD: 0.1 },
      },
      usageSegmentsComplete: true,
      usageSegments: [{
        id: 'claude:req-1:__main__',
        model: 'claude-opus-5-5',
        inputTokens: 100_000,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreateTokens: 0,
        complete: true,
      }],
    }, { source: 'claude-code' }));
    await microtasks();
    expect(effects.fn('recordSessionTurnTokens')).toHaveBeenCalledExactlyOnceWith('task', 150_000);
    expect(effects.fn('recordSchedulerTurnCost')).toHaveBeenCalledWith(expect.objectContaining({
      money: expect.objectContaining({ currency: 'USD', kind: 'value-estimate', amount: expect.closeTo(0.5, 6) }),
    }));
    await h.dispose();
  });

  it('records incremental Codex usage receipts (root + subagent + terminal error) without double-counting on done or corrupting quota snapshots', async () => {
    const h = harness(undefined, 'codex');
    pricing(false);
    try {
      const rootSegment = {
        id: 'codex:1:1',
        model: 'test-model',
        modelConfirmed: true,
        priceVariant: 'standard',
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 10,
        cacheCreateTokens: 0,
        reasoningTokens: 5,
      };
      const childSegment = {
        id: 'codex-child:1:2',
        model: 'sub-model',
        modelConfirmed: true,
        priceVariant: 'standard',
        inputTokens: 300,
        outputTokens: 40,
        cacheReadTokens: 50,
        cacheCreateTokens: 0,
        reasoningTokens: 10,
      };
      h.emit(event('account_usage', {
        type: 'codex/usage_receipt',
        usage: {
          execution: { providerId: 'xd', credentialMode: 'gateway-key', model: 'test-model' },
          promptTokens: 100, completionTokens: 20, reasoningTokens: 5, cachedTokens: 10, cacheCreationTokens: 0,
          segments: [rootSegment],
        },
      }, { source: 'codex' }));
      h.emit(event('account_usage', {
        type: 'codex/usage_receipt',
        isSubagent: true,
        usage: {
          execution: { providerId: 'xd', credentialMode: 'gateway-key', model: 'sub-model' },
          promptTokens: 300, completionTokens: 40, reasoningTokens: 10, cachedTokens: 50, cacheCreationTokens: 0,
          segments: [childSegment],
        },
      }, { source: 'codex' }));
      h.emit(event('done', {
        type: 'codex/event/task_complete',
        usage: {
          execution: { providerId: 'xd', credentialMode: 'gateway-key', model: 'test-model' },
          promptTokens: 100, completionTokens: 20, reasoningTokens: 5, cachedTokens: 10, cacheCreationTokens: 0,
          segments: [rootSegment],
        },
      }, { source: 'codex' }));
      await vi.advanceTimersByTimeAsync(0);

      expect(effects.fn('recordCodexAccountUsageSnapshot')).not.toHaveBeenCalled();

      const tokenWrites = effects.fn('recordModelTurnUsage').mock.calls
        .map(([arg]) => arg as { model: string; inputTokensDelta: number; outputTokensDelta: number; cacheReadTokensDelta: number })
        .filter((arg) => arg.inputTokensDelta > 0 || arg.outputTokensDelta > 0 || arg.cacheReadTokensDelta > 0);
      expect(tokenWrites).toEqual([
        expect.objectContaining({ agentKind: 'codex', model: 'test-model#billing=api', inputTokensDelta: 100, outputTokensDelta: 20, cacheReadTokensDelta: 10 }),
        expect.objectContaining({ agentKind: 'codex', model: 'sub-model#billing=api', inputTokensDelta: 300, outputTokensDelta: 40, cacheReadTokensDelta: 50 }),
      ]);
      expect(effects.fn('recordSessionTurnTokens').mock.calls).toEqual([
        ['task', 130],
        ['task', 390],
      ]);
      expect(effects.fn('recordCodexTurnUsage')).toHaveBeenCalledTimes(2);
      expect(effects.fn('recordSchedulerTurnCost')).toHaveBeenCalledTimes(1);

      const errorSegment = {
        id: 'codex:1:3',
        model: 'test-model',
        modelConfirmed: true,
        priceVariant: 'standard',
        inputTokens: 200,
        outputTokens: 30,
        cacheReadTokens: 0,
        cacheCreateTokens: 0,
      };
      h.emit(event('error', {
        message: 'upstream failed',
        isTerminal: true,
        usage: {
          execution: { providerId: 'xd', credentialMode: 'gateway-key', model: 'test-model' },
          promptTokens: 200, completionTokens: 30, reasoningTokens: 0, cachedTokens: 0, cacheCreationTokens: 0,
          segments: [errorSegment],
        },
      }, { source: 'codex' }));
      await vi.advanceTimersByTimeAsync(0);

      expect(effects.fn('recordSessionTurnTokens')).toHaveBeenLastCalledWith('task', 230);
    } finally {
      await h.dispose();
    }
  });

  it('records usage across continuation-tagged idle status and done before final writable settlement', async () => {
    const h = harness();
    pricing(false);
    const readSegment = {
      id: 'codex:ro:1',
      model: 'test-model',
      modelConfirmed: true,
      priceVariant: 'standard',
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 10,
      cacheCreateTokens: 0,
    };
    const writeSegment = {
      id: 'codex:rw:2',
      model: 'test-model',
      modelConfirmed: true,
      priceVariant: 'standard',
      inputTokens: 40,
      outputTokens: 5,
      cacheReadTokens: 0,
      cacheCreateTokens: 0,
    };
    effects.fn('codexUsageToTokens')
      .mockReturnValueOnce({ inputTokens: 100, outputTokens: 20, cacheReadTokens: 10, cacheCreateTokens: 0 })
      .mockReturnValueOnce({ inputTokens: 40, outputTokens: 5, cacheReadTokens: 0, cacheCreateTokens: 0 });
    try {
      h.emit(event('status', { isRunning: true }, { source: 'codex' }));
      h.emit(event('status', { isRunning: false }, { source: 'codex', turnContinuationId: 1_000_000 }));
      expect(h.activity.isSessionInTurn('task')).toBe(true);
      h.emit(event('done', {
        usage: {
          execution: { providerId: 'xd', credentialMode: 'gateway-key', model: 'test-model' },
          promptTokens: 100, completionTokens: 20, reasoningTokens: 0, cachedTokens: 10, cacheCreationTokens: 0,
          segments: [readSegment],
        },
      }, { source: 'codex', turnContinuationId: 1_000_000 }));
      expect(h.activity.isSessionInTurn('task')).toBe(true);
      expect(h.deps.onSuccessfulProductTurn).not.toHaveBeenCalled();

      h.emit(event('status', { isRunning: true }, { source: 'codex' }));
      h.emit(event('done', {
        usage: {
          execution: { providerId: 'xd', credentialMode: 'gateway-key', model: 'test-model' },
          promptTokens: 40, completionTokens: 5, reasoningTokens: 0, cachedTokens: 0, cacheCreationTokens: 0,
          segments: [writeSegment],
        },
      }, { source: 'codex' }));
      await microtasks();
      expect(h.activity.isSessionInTurn('task')).toBe(false);
      expect(effects.fn('recordCodexTurnUsage')).toHaveBeenCalledTimes(2);
      expect(effects.fn('recordSessionTurnTokens').mock.calls).toEqual([
        ['task', 130],
        ['task', 45],
      ]);
      expect(effects.fn('recordModelTurnUsage')).toHaveBeenCalledWith(
        expect.objectContaining({ inputTokensDelta: 100, outputTokensDelta: 20, cacheReadTokensDelta: 10 }),
      );
      expect(effects.fn('recordModelTurnUsage')).toHaveBeenCalledWith(
        expect.objectContaining({ inputTokensDelta: 40, outputTokensDelta: 5 }),
      );
    } finally {
      await h.dispose();
    }
  });

  it('writes ACP turnUsageDetails with generation duration and trace onto the finished assistant message', async () => {
    const h = harness(undefined, 'acp');
    const trace = {
      durationMs: 3200,
      requests: 1,
      speed: [[1000, 52.4], [3200, 56.3]],
      requestRateTimes: [3200],
      marks: [[3200, 20, 1]],
      reportedOutputTokens: 180,
    };
    try {
      effects.fn('consumeLastAssistantPersistId').mockReturnValueOnce('acp-assistant-row');
      h.emit({
        type: 'done',
        sessionTurnGeneration: 1,
        data: {
          type: 'acp/prompt_end',
          status: 'completed',
          usageModel: 'gemini-4-neon',
          usage: { inputTokens: 1000, outputTokens: 180, cacheReadTokens: 200, cacheCreationTokens: 0 },
          durationMs: 3200,
          turnDurationMs: 4100,
          generationTrace: trace,
        },
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(effects.fn('recordTurnUsageOnMessage')).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        sessionId: 'task',
        clientId: 'acp-assistant-row',
        turnUsageDetails: expect.objectContaining({
          inputTokens: 1000,
          outputTokens: 180,
          cacheReadTokens: 200,
          cacheCreateTokens: 0,
          model: 'gemini-4-neon',
          durationMs: 3200,
          turnDurationMs: 4100,
          trace,
        }),
      }));
    } finally {
      await h.dispose();
    }
  });

  it.each([true, false])('publishes a multi-model ACP estimate only when all parts are priced (%s)', async (complete) => {
    const h = harness(undefined, 'acp');
    const usage = { inputTokens: 10_000, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 };
    const receipt = event('done', {
      type: 'acp/prompt_end',
      usage: { ...usage, inputTokens: 30_000 },
      usageParts: [
        complete
          ? { usage, usageModel: 'gemini-4-neon', usagePrice: { currency: 'USD', inputPerMtok: 2 } }
          : { usage, usageModel: 'unquoted' },
        { usage, usageModel: 'gemini-4-neon', usagePrice: { currency: 'USD', inputPerMtok: 2 } },
        { usage, usageModel: 'second', usagePrice: { currency: 'CNY', inputPerMtok: 7 } },
      ],
    }, { sessionTurnGeneration: 1 });
    try {
      effects.fn('consumeLastAssistantPersistId').mockReturnValueOnce('acp-assistant-row');
      h.emit(receipt);
      h.emit(receipt);
      await microtasks();

      const usd = expect.objectContaining({ amount: 0.04, currency: 'USD', kind: 'value-estimate' });
      const cny = expect.objectContaining({ amount: expect.closeTo(0.07), currency: 'CNY', kind: 'value-estimate' });
      if (complete) {
        expect(effects.fn('recordSchedulerTurnCost')).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          sessionId: 'task',
          clientId: 'acp-assistant-row',
          money: usd,
          estimatedAmounts: [usd, cny],
          requireMessage: true,
          turnUsageDetails: expect.objectContaining({ inputTokens: 30_000, totalTokens: 30_000 }),
        }));
      } else {
        expect(effects.fn('recordSchedulerTurnCost')).not.toHaveBeenCalled();
        expect(effects.fn('recordTurnUsageOnMessage')).toHaveBeenCalledWith(expect.objectContaining({
          sessionId: 'task',
          clientId: 'acp-assistant-row',
          turnUsageDetails: expect.objectContaining({
            totalTokens: 30_000,
            hasUnpricedUsage: true,
            perModelTokens: expect.arrayContaining([expect.objectContaining({ model: 'unquoted', inputTokens: 10_000 })]),
          }),
        }));
      }
      expect(effects.fn('recordModelTurnUsage')).toHaveBeenCalledTimes(3);
      expect(effects.fn('recordSessionTurnSpend')).not.toHaveBeenCalled();
    } finally {
      await h.dispose();
    }
  });

  it.each([
    { name: 'same model across aliases crosses a tariff band', otherModel: 'google/gemini-3.1-pro-preview', invalid: false, expected: undefined },
    { name: 'another model has its own tariff bound', otherModel: 'gemini-4-neon', invalid: false, expected: 0.202 },
    { name: 'mismatched parts keep the explicit aggregate quote', otherModel: 'gemini-4-neon', invalid: true, expected: 1.1 },
  ])('uses the correct ACP prompt bound when $name', async ({ otherModel, invalid, expected }) => {
    const { BUNDLED_CATALOG } = await import('@cindy/model-providers');
    const h = harness(undefined, 'acp');
    effects.fn('getActiveCatalog').mockReturnValue(BUNDLED_CATALOG);
    const model = 'gemini-3.1-pro-preview';
    const usage = { inputTokens: 100_000, outputTokens: 0, cacheReadTokens: 10_000, cacheCreationTokens: 0 };
    try {
      h.emit(event('done', {
        type: 'acp/prompt_end',
        usageModel: model,
        usage: { ...usage, inputTokens: invalid ? 210_000 : 200_000, cacheReadTokens: 20_000 },
        ...(invalid ? { usagePrice: { currency: 'USD', inputPerMtok: 5, cacheReadPerMtok: 2.5 } } : {}),
        usageParts: [{ usage, usageModel: model }, { usage, usageModel: otherModel }],
      }, { sessionTurnGeneration: 1 }));
      await microtasks();
      const booked = effects.fn('recordModelTurnUsage').mock.calls;
      expect(booked).toHaveLength(invalid ? 1 : 2);
      expect(booked[0]?.[0]).toMatchObject({
        model,
        money: expected === undefined ? undefined : expect.objectContaining({ amount: expect.closeTo(expected, 10) }),
      });
      if (otherModel.includes('/')) expect(booked[1]?.[0]).toMatchObject({ money: undefined });
    } finally {
      await h.dispose();
    }
  });

  it('falls back to bundled model registry reference pricing for unquoted ACP turns while preserving explicit usagePrice', async () => {
    const { BUNDLED_CATALOG } = await import('@cindy/model-providers');
    const h = harness(undefined, 'acp');
    effects.fn('getActiveCatalog').mockReturnValue(BUNDLED_CATALOG);
    try {
      effects.fn('consumeLastAssistantPersistId').mockReturnValueOnce('acp-catalog-row');
      h.emit(event('done', {
        type: 'acp/prompt_end',
        status: 'completed',
        usageModel: 'gemini-4-neon',
        usage: { inputTokens: 1_000, outputTokens: 180, cacheReadTokens: 200, cacheCreationTokens: 0 },
      }, { sessionTurnGeneration: 1 }));
      await microtasks();

      const catalogMoney = expect.objectContaining({
        amount: expect.closeTo(0.00573, 10),
        currency: 'USD',
        approximate: true,
        kind: 'value-estimate',
      });
      expect(effects.fn('recordModelTurnUsage')).toHaveBeenLastCalledWith(expect.objectContaining({
        agentKind: 'acp',
        model: 'gemini-4-neon',
        money: catalogMoney,
      }));
      expect(effects.fn('recordSchedulerTurnCost')).toHaveBeenLastCalledWith(expect.objectContaining({
        sessionId: 'task',
        clientId: 'acp-catalog-row',
        money: catalogMoney,
        estimatedAmounts: [catalogMoney],
        turnUsageDetails: expect.objectContaining({
          model: 'gemini-4-neon',
          perModelCost: [expect.objectContaining({ model: 'gemini-4-neon', money: catalogMoney })],
        }),
      }));

      effects.fn('consumeLastAssistantPersistId').mockReturnValueOnce('acp-override-row');
      h.emit(event('done', {
        type: 'acp/prompt_end',
        status: 'completed',
        usageModel: 'gemini-4-neon',
        usagePrice: { currency: 'USD', inputPerMtok: 1, outputPerMtok: 2, cacheReadPerMtok: 0.1 },
        usage: { inputTokens: 1_000, outputTokens: 100, cacheReadTokens: 0, cacheCreationTokens: 0 },
      }, { sessionTurnGeneration: 2 }));
      await microtasks();

      expect(effects.fn('recordSchedulerTurnCost')).toHaveBeenLastCalledWith(expect.objectContaining({
        clientId: 'acp-override-row',
        money: expect.objectContaining({ amount: expect.closeTo(0.0012, 10), currency: 'USD', kind: 'value-estimate' }),
      }));

      effects.fn('consumeLastAssistantPersistId').mockReturnValueOnce('acp-unknown-row');
      h.emit(event('done', {
        type: 'acp/prompt_end',
        status: 'completed',
        usageModel: 'private-unlisted-model',
        usage: { inputTokens: 1_000, outputTokens: 100, cacheReadTokens: 0, cacheCreationTokens: 0 },
      }, { sessionTurnGeneration: 3 }));
      await microtasks();

      expect(effects.fn('recordModelTurnUsage')).toHaveBeenLastCalledWith(expect.objectContaining({
        model: 'private-unlisted-model',
        money: undefined,
      }));
      expect(effects.fn('recordTurnUsageOnMessage')).toHaveBeenLastCalledWith(expect.objectContaining({
        clientId: 'acp-unknown-row',
      }));
    } finally {
      await h.dispose();
    }
  });

  const tokens = { inputTokens: 100, outputTokens: 20, cacheReadTokens: 10, cacheCreateTokens: 0 };
  const segment = { ...tokens, model: 'test-model', priceVariant: 'standard' };
  function usage(source: 'codex' | 'pi') {
    return source === 'codex'
      ? { promptTokens: 100, completionTokens: 20, cachedTokens: 10, segments: [segment] }
      : { ...tokens, segments: [segment], segmentsComplete: true };
  }
  function pricing(subscription: boolean) {
    const quote = {
      providerId: subscription ? 'openai' : 'xd',
      modelId: 'test-model',
      currency: 'USD',
      source: subscription ? 'subscription-reference' : 'gateway',
      approximate: subscription,
      inputPerMtok: 1,
      outputPerMtok: 2,
      cacheReadPerMtok: 0.1,
    };
    effects.fn('getSessionProvider').mockReturnValue(subscription ? 'openai' : 'xd');
    effects
      .fn('getCodexProxyAuthInjection')
      .mockReturnValue(subscription ? 'oauth-bearer' : 'env-key');
    effects.fn('getGatewayModelPricingForModel').mockResolvedValue({ xd: { 'test-model': quote } });
    effects.fn('getModelPriceQuote').mockReturnValue(quote);
    const referenceQuote = {
      ...quote,
      providerId: 'openai',
      source: 'subscription-reference',
      approximate: true,
    };
    for (const name of [
      'getSubscriptionDirectValuePrice',
      'getCodexProviderSubscriptionValuePrice',
    ])
      effects.fn(name).mockReturnValue(referenceQuote);
    effects
      .fn('getReferenceModelPricing')
      .mockReturnValue({ openai: { 'test-model': referenceQuote } });
    effects.fn('codexUsageToTokens').mockReturnValue(tokens);
    effects.fn('piUsageToTokens').mockReturnValue(tokens);
    effects.fn('consumeLastAssistantPersistId').mockReturnValue('assistant-row');
  }

  it('persists Pi requests before settlement and drains the captured owner while pricing waits', async () => {
    const h = harness();
    pricing(false);
    const writes = vi.fn(async () => ({ changed: true }));
    const otherWrites = vi.fn(async () => ({ changed: true }));
    effects.fn('getDbClient').mockReturnValue({ tx: writes, queryOne: async () => ({ total: 130, legacy: 0.2, amount: 0.1, currency: 'USD', approximate: 0 }) });
    let release!: (value: unknown) => void;
    effects.fn('getGatewayModelPricingForModel').mockReturnValue(new Promise(resolve => { release = resolve; }));
    const receiptUsage = { ...usage('pi'), settlementId: 'receipt-turn', receipts: [
      { ...segment, recordedAt: Date.now(), id: 'pi:1' },
    ] };
    h.emit(event('account_usage', { type: 'pi/request_usage', usage: receiptUsage }, { source: 'pi' }));
    await microtasks();
    expect(writes).toHaveBeenCalledWith('usage.recordPiUsage', [expect.objectContaining({ amount: null, inputTokens: 100 })]);
    expect(effects.fn('recordModelTurnUsage')).not.toHaveBeenCalled();
    let drained = false;
    const draining = flushSessionPiTurnUsage().then(() => { drained = true; });
    effects.fn('getDbClient').mockReturnValue({ tx: otherWrites });
    await microtasks();
    expect(drained).toBe(false);
    release({ xd: { 'test-model': effects.fn('getModelPriceQuote')() } });
    await draining;
    expect(otherWrites).not.toHaveBeenCalled();
    expect(writes).toHaveBeenCalledTimes(2);
    expect(writes.mock.calls[1]).toEqual(['usage.recordPiUsage', [expect.objectContaining({ amount: expect.any(Number) })]]);
    expect(effects.fn('broadcastSessionSpend')).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: h.session.id, totalCostUsd: expect.closeTo(0.3),
    }), expect.anything());
    await h.dispose();
  });

  it('settles Pi error and done receipts without the legacy aggregate double-count path', async () => {
    const h = harness();
    pricing(false);
    const writes = vi.fn(async () => ({ changed: true }));
    effects.fn('getDbClient').mockReturnValue({ tx: writes, queryOne: async () => ({ total: 130 }) });
    const receiptUsage = { ...usage('pi'), settlementId: 'paired-turn', receipts: [
      { ...segment, recordedAt: Date.now(), id: 'pi:1' },
    ] };
    h.emit(event('error', { isTerminal: true, message: 'quota exceeded', usage: receiptUsage }, { source: 'pi' }));
    h.emit(event('done', { status: 'failed', usage: receiptUsage }, { source: 'pi' }));
    await flushSessionPiTurnUsage();
    expect(writes).toHaveBeenCalled();
    expect(effects.fn('recordModelTurnUsage')).not.toHaveBeenCalled();
    expect(effects.fn('recordSessionTurnTokens')).not.toHaveBeenCalled();
    expect(effects.fn('recordTurnSpend')).not.toHaveBeenCalled();
    expect(effects.fn('recordSchedulerTurnCost')).toHaveBeenCalledTimes(1);
    await h.dispose();
  });

  it.each([
    ['remoteHostId', undefined],
    ['remoteHostId', false],
    ['agentDeviceId', undefined],
  ] as const)('attributes Pi request receipts only with model evidence on the reporting device (%s, %s)', async (location, modelConfirmed) => {
    const h = harness();
    pricing(false);
    Object.defineProperty(h.session, location, { value: 'remote-computer' });
    const write = vi.fn(async () => ({ changed: false }));
    effects.fn('getDbClient').mockReturnValue({ tx: write });
    h.emit(event('account_usage', { type: 'pi/request_usage', usage: {
      settlementId: 'remote-settlement',
      receipts: [{ ...segment, modelConfirmed, id: 'pi:remote', recordedAt: Date.now(), unpriced: true }],
    } }, { source: 'pi' }));
    await flushSessionPiTurnUsage();
    expect(write).toHaveBeenCalledWith('usage.recordPiUsage', [expect.objectContaining({
      model: 'test-model', inputTokens: 100,
      attribution: location === 'remoteHostId'
        ? { provider: 'unknown', billingSource: 'unknown', ...(modelConfirmed === false ? { modelUnconfirmed: true } : {}) }
        : undefined,
    })]);
    await h.dispose();
  });

  it.each(['missing segments', 'unconfirmed segment'] as const)('marks SSH Pi aggregate usage with %s as unconfirmed', async evidence => {
    const h = harness();
    try {
      pricing(false);
      Object.defineProperty(h.session, 'remoteHostId', { value: 'ssh-host' });
      h.deps.readSessionModelForUsage.mockResolvedValue('selected-model');
      const turnUsage = evidence === 'missing segments' ? tokens : {
        ...tokens, segmentsComplete: true, segments: [{ ...segment, model: 'selected-model', modelConfirmed: false }],
      };
      h.emit(event('done', { usage: turnUsage }, { source: 'pi' }));
      await flushSessionPiTurnUsage();
      expect(effects.fn('recordModelTurnUsage')).toHaveBeenCalledWith(expect.objectContaining({
        agentKind: 'pi', model: 'selected-model', inputTokensDelta: 100,
        attribution: { provider: 'unknown', billingSource: 'unknown', modelUnconfirmed: true },
      }));
    } finally {
      await h.dispose();
    }
  });

  it('leaves unavailable Pi pricing pending so terminal replay can finish it', async () => {
    const h = harness();
    pricing(false);
    const quote = effects.fn('getModelPriceQuote')();
    effects.fn('getGatewayModelPricingForModel').mockResolvedValue(null);
    const writes = vi.fn(async () => ({ changed: true }));
    effects.fn('getDbClient').mockReturnValue({ tx: writes, queryOne: async () => null });
    const receiptUsage = { ...usage('pi'), settlementId: 'missing-quote', receipts: [
      { ...segment, recordedAt: Date.now(), id: 'pi:1' },
    ] };
    h.emit(event('account_usage', { type: 'pi/request_usage', usage: receiptUsage }, { source: 'pi' }));
    await flushSessionPiTurnUsage();
    expect(writes).toHaveBeenCalledTimes(1);
    expect(writes.mock.calls[0]).toEqual(['usage.recordPiUsage', [expect.objectContaining({ amount: null })]]);
    effects.fn('getGatewayModelPricingForModel').mockResolvedValue({ xd: { 'test-model': quote } });
    h.emit(event('done', { usage: receiptUsage }, { source: 'pi' }));
    await flushSessionPiTurnUsage();
    expect(writes.mock.calls[2]).toEqual(['usage.recordPiUsage', [expect.objectContaining({ amount: expect.any(Number), actualCost: true })]]);
    await h.dispose();
  });

  it.each(['estimate', 'missing'] as const)('finalizes only resolved managed-provider receipts (%s)', async mode => {
    const h = harness();
    pricing(false);
    effects.fn('getSessionProvider').mockReturnValue('managed-provider');
    effects.fn('isUserProviderSession').mockReturnValue(true);
    effects.fn('getActiveCatalog').mockReturnValue({ providers: [
      { id: 'managed-provider', auth: { method: 'api-key' }, access: { kind: 'managed' } },
    ] });
    const quote = {
      providerId: 'managed-provider', modelId: 'test-model', currency: 'USD',
      source: 'provider-reference', inputPerMtok: 1, outputPerMtok: 2, cacheReadPerMtok: 0.1,
    };
    effects.fn('getReferenceModelPricing').mockReturnValue(mode === 'missing' ? {} : {
      'managed-provider': { 'test-model': quote },
    });
    const writes = vi.fn(async (_name: string, _rows: PiUsageWrite[]) => ({ changed: true }));
    effects.fn('getDbClient').mockReturnValue({ tx: writes, queryOne: async () => null });
    h.emit(event('account_usage', { usage: { settlementId: 'managed-turn', receipts: [
      { ...segment, recordedAt: Date.now(), id: 'pi:managed' },
    ] } }, { source: 'pi' }));
    await flushSessionPiTurnUsage();
    expect(writes).toHaveBeenCalledTimes(mode === 'estimate' ? 2 : 1);
    expect(writes).toHaveBeenLastCalledWith('usage.recordPiUsage', [expect.objectContaining({
      amount: mode === 'estimate' ? 0 : null, actualCost: false,
    })]);
    expect(effects.fn('broadcastSessionSpend')).not.toHaveBeenCalled();
    await h.dispose();
  });

  it.each(['during-write', 'next-turn', 'terminal-replay'] as const)(
    'prices Pi subscription receipts in the original quote currency after account recovery (%s)', async mode => {
      const h = harness();
      pricing(true);
      effects.fn('isLedgerCurrencyKnown').mockReturnValue(false);
      let release!: (result: { changed: boolean }) => void;
      const writes = vi.fn(async () => ({ changed: true }));
      if (mode === 'during-write') writes.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
      effects.fn('getDbClient').mockReturnValue({ tx: writes, queryOne: async () => null });
      const receiptUsage = { ...usage('pi'), settlementId: 'currency-turn-1', receipts: [
        { ...segment, recordedAt: Date.now(), id: 'pi:1' },
      ] };
      h.emit(event('account_usage', { type: 'pi/request_usage', usage: receiptUsage }, { source: 'pi' }));
      if (mode !== 'during-write') {
        await flushSessionPiTurnUsage();
        expect(writes).toHaveBeenLastCalledWith('usage.recordPiUsage', [expect.objectContaining({
          currency: 'USD', amount: expect.any(Number), actualCost: false,
        })]);
      }
      effects.fn('currentLedgerCurrency').mockReturnValue('CNY');
      effects.fn('isLedgerCurrencyKnown').mockReturnValue(true);
      if (mode === 'during-write') release({ changed: true });
      else h.emit(event(mode === 'terminal-replay' ? 'done' : 'account_usage', {
        usage: { ...receiptUsage, settlementId: mode === 'next-turn' ? 'currency-turn-2' : receiptUsage.settlementId },
      }, { source: 'pi' }));
      await flushSessionPiTurnUsage();
      expect(writes).toHaveBeenLastCalledWith('usage.recordPiUsage', [expect.objectContaining({
        currency: 'USD', amount: expect.any(Number), actualCost: false,
      })]);
      await h.dispose();
    },
  );

  it('keeps a confirmed Pi currency with its owner when a late write crosses an account boundary', async () => {
    const h = harness();
    pricing(true);
    const currentScope = vi.spyOn(broadcastTap, 'isDataOwnerBroadcastScopeCurrent').mockReturnValue(true);
    let release!: (result: { changed: boolean }) => void;
    const writes = vi.fn(async () => ({ changed: true }))
      .mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    effects.fn('getDbClient').mockReturnValue({ tx: writes, queryOne: async () => null });
    try {
      h.emit(event('account_usage', { usage: { settlementId: 'owner-currency', receipts: [
        { ...segment, recordedAt: Date.now(), id: 'pi:1' },
      ] } }, { source: 'pi' }));
      currentScope.mockReturnValue(false);
      effects.fn('currentLedgerCurrency').mockReturnValue('CNY');
      release({ changed: true });
      await flushSessionPiTurnUsage();
      expect(writes).toHaveBeenLastCalledWith('usage.recordPiUsage', [expect.objectContaining({
        currency: 'USD', amount: expect.any(Number), actualCost: false,
      })]);
    } finally { currentScope.mockRestore(); await h.dispose(); }
  });

  it.each(['recover', 'owner-switch', 'unavailable'] as const)('recovers durable Pi receipts without a terminal event (%s)', async mode => {
    const h = harness();
    pricing(false);
    const quote = effects.fn('getModelPriceQuote')();
    effects.fn('getGatewayModelPricingForModel').mockResolvedValue(null);
    const writes = vi.fn(async (_name: string, _rows: PiUsageWrite[]) => ({ changed: true }));
    effects.fn('getDbClient').mockReturnValue({ tx: writes, queryOne: async () => null });
    h.emit(event('account_usage', { usage: { settlementId: 'recover-turn', receipts: [
      { ...segment, recordedAt: Date.now(), id: 'pi:recover' },
    ] } }, { source: 'pi' }));
    await flushSessionPiTurnUsage();
    const saved = JSON.parse(writes.mock.calls[0][1][0].pricingPayload!);
    saved.day = '2020-01-01';
    await h.dispose();
    const pendingRow = { rowId: 1, sessionId: 'task', settlementId: 'recover-turn', receiptId: 'pi:recover', payload: JSON.stringify(saved) };
    const replayWrites = vi.fn(async (_name: string, _rows: PiUsageWrite[]) => ({ changed: true }));
    const rows = mode === 'unavailable' ? Array.from({ length: 20 }, (_, index) => ({ ...pendingRow, rowId: index + 1 })) : [pendingRow];
    const query = vi.fn(async (_sql: string, params: number[]) => params[0] === 0 ? rows : []);
    const db = { tx: replayWrites, query, queryOne: async () => null } as unknown as DbClient;
    setCurrentDbClient(db, 'pi-recovery-owner');
    let release!: (value: unknown) => void;
    effects.fn('getGatewayModelPricing').mockReturnValue(new Promise(resolve => { release = resolve; }));
    effects.fn('getGatewayModelPricingForModel').mockClear();
    effects.fn('getReferenceModelPricing').mockClear();
    effects.fn('broadcastSessionTokens').mockClear();
    effects.fn('rebroadcastTodaySpend').mockClear();
    try {
      const recovery = retryPendingPiUsageReceipts();
      await microtasks();
      expect(replayWrites).not.toHaveBeenCalled();
      if (mode === 'owner-switch') clearCurrentDbClient();
      release(mode === 'unavailable' ? null : { xd: { 'test-model': quote } });
      await recovery;
      expect(replayWrites).toHaveBeenCalledTimes(mode === 'recover' ? 1 : 0);
      expect(effects.fn('getGatewayModelPricing')).toHaveBeenCalledTimes(1);
      expect(effects.fn('getGatewayModelPricingForModel')).not.toHaveBeenCalled();
      expect(effects.fn('getReferenceModelPricing')).not.toHaveBeenCalled();
      expect(effects.fn('broadcastSessionTokens')).not.toHaveBeenCalled();
      expect(effects.fn('rebroadcastTodaySpend')).toHaveBeenCalledTimes(mode === 'recover' ? 1 : 0);
      if (mode === 'recover') expect(replayWrites).toHaveBeenLastCalledWith('usage.recordPiUsage', [expect.objectContaining({
        amount: expect.any(Number), actualCost: true, day: '2020-01-01', receiptId: 'pi:recover',
      })]);
    } finally { clearCurrentDbClient(db); await flushSessionPiTurnUsage(); }
  });

  it('reuses one reference pricing snapshot per recovery pass and yields during large unpriceable backlogs', async () => {
    vi.useRealTimers();
    const h = harness();
    pricing(false);
    effects.fn('getReferenceModelPricing').mockReturnValue({});
    effects.fn('getCodexProviderSubscriptionValuePrice').mockReturnValue(undefined);
    effects.fn('getSubscriptionDirectValuePrice').mockReturnValue(undefined);
    effects.fn('getModelPriceQuote').mockReturnValue(undefined);
    const writes = vi.fn(async (_name: string, _rows: PiUsageWrite[]) => ({ changed: true }));
    effects.fn('getDbClient').mockReturnValue({ tx: writes, queryOne: async () => null });
    h.emit(event('account_usage', { usage: { settlementId: 'sub-backlog', receipts: [
      { ...segment, model: 'chatgpt/unpriced-codex-model', id: 'pi:sub-unpriced', recordedAt: Date.now() },
    ] } }, { source: 'pi' }));
    await flushSessionPiTurnUsage();
    const savedPayload = writes.mock.calls[0][1][0].pricingPayload!;
    await h.dispose();

    const allRows = Array.from({ length: 120 }, (_, index) => ({
      rowId: index + 1,
      sessionId: 'task',
      settlementId: `sub-backlog-${index}`,
      receiptId: 'pi:sub-unpriced',
      payload: savedPayload,
    }));
    const replayWrites = vi.fn(async (_name: string, _rows: PiUsageWrite[]) => ({ changed: true }));
    const query = vi.fn(async (_sql: string, params: number[]) =>
      allRows.filter(row => row.rowId > params[0]).slice(0, 100));
    const db = { tx: replayWrites, query, queryOne: async () => null } as unknown as DbClient;
    effects.fn('getGatewayModelPricing').mockResolvedValue({});
    effects.fn('getReferenceModelPricing').mockClear();
    setCurrentDbClient(db, 'pi-backlog-owner');
    let settled = false;
    let yieldedDuringRecovery = false;
    try {
      const recovery = retryPendingPiUsageReceipts().then(() => { settled = true; });
      const probe = new Promise<void>(resolve => {
        setImmediate(() => {
          if (!settled) yieldedDuringRecovery = true;
          resolve();
        });
      });
      await Promise.all([recovery, probe]);
      expect(effects.fn('getReferenceModelPricing')).toHaveBeenCalledTimes(1);
      expect(yieldedDuringRecovery).toBe(true);
      expect(replayWrites).not.toHaveBeenCalled();
    } finally {
      clearCurrentDbClient(db);
      await flushSessionPiTurnUsage();
    }
  });

  it.each(['priced', 'missing-write-price', 'legacy-summary'] as const)(
    'preserves Codex cache writes without guessing cost (%s)', async (mode) => {
      const h = harness();
      pricing(false);
      const writes = mode === 'legacy-summary' ? 0 : 50;
      const allTokens = { ...tokens, cacheCreateTokens: writes };
      effects.fn('codexUsageToTokens').mockReturnValue(allTokens);
      effects.fn('getModelPriceQuote').mockReturnValue({
        providerId: 'xd', modelId: 'test-model', currency: 'USD', source: 'gateway',
        inputPerMtok: 1, outputPerMtok: 2, cacheReadPerMtok: 0.1,
        ...(mode !== 'missing-write-price' ? { cacheCreatePerMtok: 1.25 } : {}),
      });
      h.emit(event('done', { usage: {
        promptTokens: 100, completionTokens: 20, cachedTokens: 10,
        ...(mode !== 'legacy-summary' ? { cacheCreationTokens: 50 } : {}),
        segments: [{ ...segment, cacheCreateTokens: 50 }],
      } }, { source: 'codex' }));
      await microtasks();
      expect(effects.fn('recordSessionTurnTokens')).toHaveBeenCalledWith('task', 130 + writes);
      expect(effects.fn('recordModelTurnUsage')).toHaveBeenCalledWith(expect.objectContaining({
        inputTokensDelta: 100, outputTokensDelta: 20, cacheReadTokensDelta: 10,
        cacheCreateTokensDelta: writes,
      }));
      if (mode === 'priced') {
        expect(effects.fn('recordSchedulerTurnCost')).toHaveBeenCalledWith(expect.objectContaining({
          money: expect.objectContaining({ amount: 0.0002035 }),
          turnUsageDetails: expect.objectContaining({ cacheCreateTokens: 50 }),
        }));
        expect(effects.fn('recordModelTurnUsage')).toHaveBeenLastCalledWith(expect.objectContaining({
          inputTokensDelta: 0, outputTokensDelta: 0, cacheReadTokensDelta: 0, cacheCreateTokensDelta: 0,
        }));
      } else {
        expect(effects.fn('recordTurnSpend')).not.toHaveBeenCalled();
        expect(effects.fn('recordTurnUsageOnMessage')).toHaveBeenCalledWith(expect.objectContaining({
          turnUsageDetails: expect.objectContaining({ cacheCreateTokens: writes }),
        }));
      }
      await h.dispose();
    },
  );

  it.each([
    ['codex', false],
    ['codex', true],
    ['pi', false],
    ['pi', true],
  ] as const)(
    '%s attributes %s subscription pricing without changing token facts',
    async (source, subscription) => {
      const h = harness();
      pricing(subscription);
      h.emit(event('done', { usage: { ...usage(source), reasoningTokens: 5 } }, { source }));
      await microtasks();
      expect(effects.fn('recordSessionTurnTokens')).toHaveBeenCalledWith('task', 130);
      expect(effects.fn('recordModelTurnUsage')).toHaveBeenCalledWith(
        expect.objectContaining({
          inputTokensDelta: 100,
          outputTokensDelta: 20,
          cacheReadTokensDelta: 10,
        }),
      );
      expect(effects.fn('recordSchedulerTurnCost')).toHaveBeenCalledWith(
        expect.objectContaining({
          clientId: 'assistant-row',
          money: expect.objectContaining({ kind: subscription ? 'value-estimate' : 'actual-cost' }),
        }),
      );
      expect(effects.fn('recordTurnSpend')).toHaveBeenCalledTimes(subscription ? 0 : 1);
      expect(effects.fn('recordSessionTurnSpend')).toHaveBeenCalledTimes(subscription ? 0 : 1);
      if (source === 'codex') {
        expect(effects.fn('recordModelTurnUsage')).toHaveBeenCalledTimes(subscription ? 1 : 2);
        expect(effects.fn('recordModelTurnUsage')).toHaveBeenLastCalledWith(expect.objectContaining({
          model: `test-model#billing=${subscription ? 'subscription' : 'api'}`,
          money: expect.objectContaining({ kind: subscription ? 'value-estimate' : 'actual-cost' }),
          inputTokensDelta: subscription ? 100 : 0,
          outputTokensDelta: subscription ? 20 : 0,
          cacheReadTokensDelta: subscription ? 10 : 0,
          cacheCreateTokensDelta: 0,
        }));
        expect(effects.fn('recordSchedulerTurnCost')).toHaveBeenCalledWith(expect.objectContaining({
          turnUsageDetails: expect.objectContaining({
            providerId: subscription ? 'openai' : 'xd',
            billingSource: subscription ? 'subscription' : 'cindy-ai',
          }),
        }));
        expect(effects.fn('triggerClaudeAccountUsageRefresh')).toHaveBeenCalledTimes(subscription ? 0 : 1);
      }
      ordered('broadcast', 'recordSessionTurnTokens');
      await h.dispose();
    },
  );

  it('writes Codex and Pi subscription tokens and estimates in quote currency on a CNY ledger', async () => {
    const h = harness();
    pricing(true);
    effects.fn('currentLedgerCurrency').mockReturnValue('CNY');
    const piWrites = vi.fn(async () => ({ changed: true }));
    effects.fn('getDbClient').mockReturnValue({ tx: piWrites, queryOne: async () => null });

    h.emit(event('done', { usage: { ...usage('codex'), reasoningTokens: 5 } }, { source: 'codex' }));
    await microtasks();
    expect(effects.fn('recordModelTurnUsage')).toHaveBeenCalledTimes(1);
    expect(effects.fn('recordModelTurnUsage')).toHaveBeenCalledWith(expect.objectContaining({
      agentKind: 'codex',
      model: 'test-model#billing=subscription',
      money: expect.objectContaining({ currency: 'USD', kind: 'value-estimate' }),
      inputTokensDelta: 100,
      outputTokensDelta: 20,
      cacheReadTokensDelta: 10,
    }));

    h.emit(event('account_usage', {
      type: 'pi/request_usage',
      usage: {
        ...usage('pi'),
        settlementId: 'cny-ledger-pi-sub',
        receipts: [{ ...segment, recordedAt: Date.now(), id: 'pi:cny-sub-1' }],
      },
    }, { source: 'pi' }));
    await flushSessionPiTurnUsage();
    expect(piWrites).toHaveBeenCalledTimes(2);
    for (const [, rows] of piWrites.mock.calls as unknown as Array<[string, Array<{ currency: string; model: string }>]>) {
      expect(rows[0]).toMatchObject({ currency: 'USD', model: 'test-model#billing=subscription' });
    }
    await h.dispose();
  });

  it.each(['provider-oauth', 'gateway-key'])('gates company usage on the executing credential (%s)', async credentialMode => {
    const h = harness();
    pricing(false);
    effects.fn('getSessionProvider').mockReturnValue('custom');
    effects.fn('isUserProviderSession').mockReturnValue(true);
    const record = vi.fn();
    installCompanyUsageCapture(() => record);
    installExecutionReporting({
      direct: provider => provider === 'custom', available: () => true, challenge: () => null,
      issue: async () => null, redeem: async () => undefined,
    });
    try {
      h.emit(event('status', { isRunning: true }));
      h.emit(event('done', { usage: { ...usage('codex'), execution: {
        providerId: 'custom', credentialMode, model: 'test-model',
      } } }));
      await microtasks();
      expect(effects.fn('recordModelTurnUsage')).toHaveBeenCalled();
      if (credentialMode === 'gateway-key') {
        expect(record).not.toHaveBeenCalled();
      } else {
        expect(record).toHaveBeenCalledTimes(1);
        expect(record).toHaveBeenCalledWith([
          { model: 'test-model', input: 100, output: 20, cacheRead: 10, cacheWrite: 0 },
        ]);
      }
    } finally {
      installCompanyUsageCapture(() => undefined);
      installExecutionReporting(undefined);
      await h.dispose();
    }
  });

  it('settles the executing Codex route and model when the global proxy points elsewhere', async () => {
    const h = harness();
    pricing(false);
    h.emit(event('done', { usage: { ...usage('codex'), execution: {
      providerId: 'openai', credentialMode: 'oauth-bearer', model: 'test-model',
    } } }, { source: 'codex' }));
    await microtasks();
    expect(effects.fn('recordModelTurnUsage')).toHaveBeenCalledWith(expect.objectContaining({
      model: 'test-model#billing=subscription', inputTokensDelta: 100,
      attribution: { provider: 'openai', billingSource: 'subscription', modelUnconfirmed: true },
    }));
    expect(effects.fn('recordTurnSpend')).not.toHaveBeenCalled();
    await h.dispose();
  });

  it.each([
    ['codex', 'anthropic', 'claude'],
    ['codex', 'claude-account', 'claude'],
    ['pi', 'claude-account', 'claude'],
    ['pi', 'xai-account', 'xai'],
  ] as const)('records %s subscription usage for %s without actual charges', async (source, providerId, native) => {
    const h = harness();
    pricing(true);
    effects.fn('getSessionProvider').mockReturnValue(providerId);
    effects.fn('isUserProviderSession').mockReturnValue(providerId !== 'anthropic');
    effects.fn('getActiveCatalog').mockReturnValue({ providers: [{ id: providerId,
      auth: { method: 'oauth', native }, access: { kind: 'subscription' } }] });
    h.emit(event('done', { usage: usage(source) }, { source }));
    await microtasks();
    expect(effects.fn('recordModelTurnUsage')).toHaveBeenCalledWith(expect.objectContaining({
      model: expect.stringContaining('#billing=subscription'),
      inputTokensDelta: 100, outputTokensDelta: 20, cacheReadTokensDelta: 10,
      money: expect.objectContaining({ kind: 'value-estimate' }),
    }));
    expect(effects.fn(native === 'claude' ? 'triggerClaudeSubscriptionUsageRefresh' : 'triggerXaiSubscriptionUsageRefresh'))
      .toHaveBeenCalledWith(providerId);
    expect(effects.fn('recordTurnSpend')).not.toHaveBeenCalled();
    expect(effects.fn('recordSessionTurnSpend')).not.toHaveBeenCalled();
    await h.dispose();
  });

  it.each(([
    ['pi', 'claude'], ['pi', 'xai'], ['pi', 'codex'],
    ['codex', 'claude'], ['codex', 'xai'], ['codex', 'codex'],
  ] as const).flatMap(([source, native]) => [[source, native, false] as const, [source, native, true] as const]))('keeps %s %s subscription identity after deletion (error=%s)', async (source, native, failed) => {
    const h = harness();
    pricing(true);
    effects.fn('getSessionProvider').mockReturnValue('old-account');
    effects.fn('isUserProviderSession').mockReturnValue(true);
    effects.fn('getActiveCatalog').mockReturnValue({ providers: [{ id: 'old-account',
      auth: { method: 'oauth', native }, access: { kind: 'subscription' } }] });
    h.emit(event('status', { isRunning: true }, { source }));
    effects.fn('getSessionProvider').mockReturnValue('xd');
    effects.fn('getActiveCatalog').mockReturnValue({ providers: [] });
    effects.fn('isUserProviderSession').mockReturnValue(false);
    h.emit(event('status', { isRunning: true }, { source }));
    if (failed) h.emit(event('error', { message: 'provider failed', isTerminal: true }, { source }));
    h.emit(event('done', { usage: usage(source) }, { source }));
    await microtasks();
    expect(effects.fn('recordModelTurnUsage')).toHaveBeenCalledWith(expect.objectContaining({
      model: expect.stringContaining('#billing=subscription'), inputTokensDelta: 100,
      outputTokensDelta: 20, cacheReadTokensDelta: 10,
      money: expect.objectContaining({ kind: 'value-estimate' }),
    }));
    expect(effects.fn('getCodexProviderSubscriptionValuePrice')).toHaveBeenCalledWith(
      'old-account', expect.anything(), expect.anything(), ...(source === 'pi' ? [undefined, undefined, 'pi'] : []),
    );
    expect(effects.fn('recordTurnSpend')).not.toHaveBeenCalled();
    expect(effects.fn('recordSessionTurnSpend')).not.toHaveBeenCalled();
    expect(h.deps.turnUsageContextBySession.has('task')).toBe(false);
    h.emit(event('status', { isRunning: true }, { source }));
    expect(h.deps.turnUsageContextBySession.get('task')?.providerId).toBe('xd');
    await h.dispose();
  });

  it('overwrites failed-turn billing identity when the next turn starts without a paired done', async () => {
    const h = harness();
    pricing(true);
    h.emit(event('status', { isRunning: true }, { source: 'pi' }));
    expect(h.deps.turnUsageContextBySession.get('task')?.providerId).toBe('openai');
    h.emit(event('error', { message: 'provider failed', isTerminal: true }, { source: 'pi' }));
    effects.fn('getSessionProvider').mockReturnValue('xd');
    h.emit(event('status', { isRunning: true }, { source: 'pi', turnAttemptToken: 2 }));
    expect(h.deps.turnUsageContextBySession.get('task')?.providerId).toBe('xd');
    await h.dispose();
  });

  it('preserves the turn-start model for Codex terminal error usage when the session model switches on error', async () => {
    const h = harness(undefined, 'codex');
    pricing(false);
    let currentModel = 'model-a';
    h.deps.readSessionModelForUsage.mockImplementation(async () => currentModel);
    h.deps.settlePendingSessionRuntimeControlHolder.mockImplementation(() => {
      currentModel = 'model-b';
    });
    h.emit(event('status', { isRunning: true }, { source: 'codex' }));
    h.emit(event('error', {
      message: 'stream failed',
      isTerminal: true,
      usage: {
        segments: [{ id: 'codex:err-switch', inputTokens: 100, outputTokens: 20, cacheReadTokens: 10, cacheCreateTokens: 0 }],
      },
    }, { source: 'codex' }));
    await microtasks();
    expect(h.deps.readSessionModelForUsage).toHaveBeenCalledTimes(1);
    expect(effects.fn('recordModelTurnUsage')).toHaveBeenCalledWith(expect.objectContaining({
      model: 'model-a#billing=api',
      inputTokensDelta: 100,
      outputTokensDelta: 20,
      cacheReadTokensDelta: 10,
    }));
    await h.dispose();
  });

  it('preserves the turn-start model for Pi terminal error receipts when the session model switches on error', async () => {
    const h = harness(undefined, 'pi');
    pricing(false);
    const writes = vi.fn(async () => ({ changed: true }));
    effects.fn('getDbClient').mockReturnValue({ tx: writes, queryOne: async () => null });
    effects.fn('consumeLastAssistantPersistId').mockReturnValue('assistant-pi-err');
    let currentModel = 'model-a';
    h.deps.readSessionModelForUsage.mockImplementation(async () => currentModel);
    h.deps.settlePendingSessionRuntimeControlHolder.mockImplementation(() => {
      currentModel = 'model-b';
    });
    h.emit(event('status', { isRunning: true }, { source: 'pi' }));
    h.emit(event('error', {
      message: 'quota exceeded',
      isTerminal: true,
      usage: {
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 10,
        cacheCreationTokens: 0,
        settlementId: 'pi-err-switch',
        receipts: [{ id: 'pi:err-switch-1', inputTokens: 100, outputTokens: 20, cacheReadTokens: 10, cacheCreateTokens: 0, recordedAt: Date.now() }],
      },
    }, { source: 'pi' }));
    await flushSessionPiTurnUsage();
    expect(h.deps.readSessionModelForUsage).toHaveBeenCalledTimes(1);
    expect(effects.fn('recordTurnUsageOnMessage')).toHaveBeenCalledWith(expect.objectContaining({
      clientId: 'assistant-pi-err',
      turnUsageDetails: expect.objectContaining({ model: 'model-a' }),
    }));
    await h.dispose();
  });

  it.each(['claude-code', 'codex', 'pi'] as const)('preserves the turn-start model across paired %s error and done and refreshes on the next turn after an unpaired error', async (source) => {
    const h = harness(undefined, source);
    pricing(false);
    let currentModel = 'model-a';
    h.deps.readSessionModelForUsage.mockImplementation(async () => currentModel);
    h.emit(event('status', { isRunning: true }, { source }));
    currentModel = 'model-b';
    effects.fn('consumeLastAssistantPersistId')
      .mockReturnValueOnce('assistant-paired')
      .mockReturnValueOnce(undefined);
    h.emit(event('error', { message: 'provider failed', isTerminal: true }, { source }));
    expect(h.deps.turnModelPromiseBySession.has('task')).toBe(true);
    h.emit(event(
      'done',
      source === 'claude-code'
        ? { total_cost_usd: 0, duration_ms: 20 }
        : source === 'codex'
          ? { usage: usage('codex') }
          : { usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 10, cacheCreationTokens: 0 } },
      { source },
    ));
    await microtasks();
    expect(h.deps.readSessionModelForUsage).toHaveBeenCalledTimes(1);
    expect(h.deps.turnModelPromiseBySession.has('task')).toBe(false);
    if (source === 'claude-code') {
      expect(effects.fn('recordTurnUsageOnMessage')).toHaveBeenCalledWith(expect.objectContaining({
        clientId: 'assistant-paired',
        turnUsageDetails: expect.objectContaining({ model: 'model-a' }),
      }));
    } else if (source === 'codex') {
      expect(effects.fn('recordModelTurnUsage')).toHaveBeenCalledWith(expect.objectContaining({
        model: 'model-a#billing=api',
      }));
    } else {
      expect(effects.fn('recordModelTurnUsage')).toHaveBeenCalledWith(expect.objectContaining({
        model: 'model-a',
      }));
    }

    h.emit(event('status', { isRunning: true }, { source }));
    expect(await h.deps.turnModelPromiseBySession.get('task')).toBe('model-b');
    currentModel = 'model-c';
    h.emit(event('error', { message: 'unpaired failure', isTerminal: true }, { source }));
    h.emit(event('status', { isRunning: true }, { source, turnAttemptToken: 2 }));
    expect(await h.deps.turnModelPromiseBySession.get('task')).toBe('model-c');
    await h.dispose();
  });

  it('cancels pending Claude continuation wall-clock state on terminal error so a later turn starts a fresh clock and usage target', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const h = harness(undefined, 'claude-code');
    pricing(false);
    try {
      h.emit(event('status', { isRunning: true }, { source: 'claude-code' }));
      effects.fn('consumeLastAssistantPersistId').mockReturnValueOnce('assistant-turn-1');
      h.emit(event('done', { result: 'partial' }, { source: 'claude-code', turnContinuationId: 0 }));
      h.deps.productTurnWallClockTracker.preserveForContinuation('task');

      vi.setSystemTime(5_000);
      h.emit(event('error', { message: 'stream crashed', isTerminal: true }, { source: 'claude-code' }));

      vi.setSystemTime(600_000);
      h.emit(event('status', { isRunning: true }, { source: 'claude-code' }));
      vi.setSystemTime(602_000);
      effects.fn('consumeLastAssistantPersistId').mockReturnValueOnce('assistant-turn-2');
      h.emit(event('done', { total_cost_usd: 0, duration_ms: 20 }, { source: 'claude-code' }));
      await vi.advanceTimersByTimeAsync(0);
      expect(effects.fn('recordTurnUsageOnMessage')).toHaveBeenLastCalledWith({
        sessionId: 'task',
        clientId: 'assistant-turn-2',
        turnUsageDetails: expect.objectContaining({ turnDurationMs: 2_000 }),
      });

      effects.fn('recordTurnUsageOnMessage').mockClear();
      vi.setSystemTime(700_000);
      h.emit(event('status', { isRunning: true }, { source: 'claude-code' }));
      effects.fn('consumeLastAssistantPersistId').mockReturnValueOnce('assistant-stale');
      h.emit(event('done', { result: 'partial-2' }, { source: 'claude-code', turnContinuationId: 1 }));
      h.deps.productTurnWallClockTracker.preserveForContinuation('task');
      vi.setSystemTime(705_000);
      h.emit(event('error', { message: 'stream crashed again', isTerminal: true }, { source: 'claude-code' }));

      vi.setSystemTime(800_000);
      h.emit(event('status', { isRunning: true }, { source: 'claude-code' }));
      vi.setSystemTime(803_000);
      effects.fn('consumeLastAssistantPersistId').mockReturnValueOnce(undefined);
      h.emit(event('done', { total_cost_usd: 0, duration_ms: 20 }, { source: 'claude-code' }));
      await vi.advanceTimersByTimeAsync(0);
      expect(effects.fn('recordTurnUsageOnMessage')).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      await h.dispose();
    }
  });

  it.each([['openai-account', 'codex', 'chatgpt/gpt-5.6-luna'], ['claude-account', 'claude', 'claude-sonnet-4-6'], ['xai-account', 'xai', 'xai/grok-4.6']])('uses the %s Pi subscription price override', async (providerId, native, model) => {
    const h = harness();
    pricing(true);
    effects.fn('getSessionProvider').mockReturnValue(providerId);
    effects.fn('isUserProviderSession').mockReturnValue(true);
    effects.fn('getActiveCatalog').mockReturnValue({ providers: [{ id: providerId, source: 'user', auth: { method: 'oauth', native }, access: { kind: 'subscription' } }] });
    h.emit(event('done', { usage: { ...tokens, segments: [{ ...segment, model }], segmentsComplete: true } }, { source: 'pi' }));
    await microtasks();
    expect(effects.fn('getCodexProviderSubscriptionValuePrice')).toHaveBeenCalledWith(providerId, model, expect.anything(), undefined, undefined, 'pi');
    expect(effects.fn('recordTurnSpend')).not.toHaveBeenCalled();
    expect(effects.fn('recordSchedulerTurnCost')).toHaveBeenCalledWith(expect.objectContaining({ money: expect.objectContaining({ kind: 'value-estimate' }) }));
    await h.dispose();
  });

  it.each(['codex', 'claude-code'] as const)(
    'keeps remote %s usage out of local gateway charges',
    async (source) => {
      const h = harness();
      pricing(false);
      Object.defineProperty(h.session, 'remoteHostId', { value: 'ssh-host' });
      h.deps.lastReportedCostUsdBySession.set('task', 10);
      h.emit(
        event(
          'done',
          source === 'codex'
            ? { usage: usage('codex') }
            : {
                total_cost_usd: 12,
                duration_ms: 100,
                usage: { input_tokens: 100, output_tokens: 20 },
              },
          { source },
        ),
      );
      await microtasks();
      expect(effects.fn('recordTurnSpend')).not.toHaveBeenCalled();
      expect(effects.fn('recordSessionTurnSpend')).not.toHaveBeenCalled();
      expect(effects.fn('recordSchedulerTurnCost')).not.toHaveBeenCalledWith(
        expect.objectContaining({ money: expect.objectContaining({ kind: 'actual-cost' }) }),
      );
      if (source === 'codex')
        expect(effects.fn('recordModelTurnUsage')).toHaveBeenCalledWith(
          expect.objectContaining({ inputTokensDelta: 100 }),
        );
      else
        expect(effects.fn('recordTurnUsageOnMessage')).toHaveBeenCalledWith(
          expect.objectContaining({
            clientId: 'assistant-row',
            turnUsageDetails: expect.objectContaining({ turnDurationMs: 100 }),
          }),
        );
      await h.dispose();
    },
  );

  const borrowedView = (id: string, extra: Record<string, unknown>) => ({
    id, name: `Borrowed ${id}`, source: 'builtin', agents: ['claude-code', 'pi'], connected: true, routing: {}, models: {}, ...extra,
  }) as unknown as ProviderView;
  const claudeDone = (id: number) => event('done', {
    total_cost_usd: id, modelUsageCumulativeStartsAtZero: true,
    modelUsage: { 'claude-opus-5-5': { inputTokens: 100 * id, outputTokens: 20 * id, costUSD: id } },
    usageSegmentsComplete: true,
    usageSegments: [{ id: `request-${id}`, model: 'claude-opus-5-5', inputTokens: 100 * id, outputTokens: 20 * id,
      cacheReadTokens: 0, cacheCreateTokens: 0, complete: true }],
  }, { source: 'claude-code' });
  function borrow(h: ReturnType<typeof harness>, providerId: string, quote: 'subscription' | 'api') {
    pricing(false);
    effects.fn('getSessionProvider').mockReturnValue(providerId);
    effects.fn('getActiveCatalog').mockReturnValue({ providers: [] });
    effects.fn('isUserProviderSession').mockReturnValue(false);
    if (quote === 'api') {
      for (const name of ['getModelPriceQuote', 'getCodexProviderSubscriptionValuePrice']) effects.fn(name).mockReturnValue(undefined);
    }
    Object.defineProperty(h.session, 'agentDeviceId', { value: 'lender' });
  }
  const loaded = vi.fn<(deviceId: string) => Promise<unknown>>(async () => undefined);
  beforeEach(() => {
    resetDeviceProviderFactsForTests();
    loaded.mockReset().mockResolvedValue(undefined);
    bindTurnUsagePorts({ loadDeviceProviders: loaded });
  });

  it.each([
    ['claude-code', 'anthropic-sub-a1b2c3d4', { auth: { method: 'oauth', native: 'claude' }, access: { kind: 'subscription' } }],
    ['claude-code', 'anthropic-sub-a1b2c3d4', undefined],
    ['claude-code', 'second-grok', { auth: { method: 'oauth', native: 'xai' }, access: { kind: 'subscription' } }],
    ['pi', 'openai-sub-a1b2c3d4', undefined],
    ['pi', 'second-codex', { source: 'user', auth: { method: 'oauth', native: 'codex' }, access: { kind: 'subscription' } }],
    ['pi', 'second-grok', { source: 'user', auth: { method: 'oauth', native: 'xai' }, access: { kind: 'subscription' } }],
  ] as const)('bills %s turns on a borrowed %s subscription as an estimate', async (source, providerId, view) => {
    const h = harness(undefined, source);
    borrow(h, providerId, 'subscription');
    if (view) rememberDeviceProviders('lender', [borrowedView(providerId, view)]);
    h.emit(event('status', { isRunning: true }, { source }));
    h.emit(source === 'pi' ? event('done', { usage: usage('pi') }, { source }) : claudeDone(1));
    await microtasks();
    expect(loaded).toHaveBeenCalledTimes(view ? 0 : 1);
    expect(effects.fn('recordSchedulerTurnCost')).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      money: expect.objectContaining({ kind: 'value-estimate' }),
      turnUsageDetails: expect.objectContaining({ providerId, billingSource: 'subscription',
        ...(view ? { providerName: `Borrowed ${providerId}` } : {}) }),
    }));
    for (const name of ['recordTurnSpend', 'recordSessionTurnSpend', 'recordSubscriptionCapacityTurn'])
      expect(effects.fn(name), name).not.toHaveBeenCalled();
    await h.dispose();
  });

  it('keeps a borrowed API provider as actual cost even when a local subscription shares its id', async () => {
    const h = harness(undefined, 'claude-code');
    borrow(h, 'team-api', 'api');
    effects.fn('getActiveCatalog').mockReturnValue({ providers: [
      { id: 'team-api', auth: { method: 'oauth', native: 'claude' }, access: { kind: 'subscription' } },
    ] });
    rememberDeviceProviders('lender', [borrowedView('team-api', { source: 'user', auth: { method: 'apiKey' }, access: { kind: 'api' } })]);
    h.emit(event('status', { isRunning: true }, { source: 'claude-code' }));
    h.emit(claudeDone(1));
    await microtasks();
    expect(effects.fn('recordSchedulerTurnCost')).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      money: expect.objectContaining({ kind: 'actual-cost', amount: 1 }),
      turnUsageDetails: expect.objectContaining({ providerId: 'team-api', billingSource: 'provider' }),
    }));
    expect(effects.fn('recordTurnSpend')).toHaveBeenCalledOnce();
    await h.dispose();
  });

  it.each([
    ['claude-code', undefined], ['pi', undefined],
    ['claude-code', { auth: { method: 'apiKey' }, access: { kind: 'api' } }],
    ['pi', { source: 'user', auth: { method: 'oauth', native: 'claude' }, access: { kind: 'subscription' } }],
  ] as const)('never charges a %s turn whose lending computer did not say how it is billed (local provider with the same id: %o)', async (source, local) => {
    const h = harness(undefined, source);
    borrow(h, 'team-source', 'api');
    if (local) effects.fn('getActiveCatalog').mockReturnValue({ providers: [{ id: 'team-source', name: 'Local', ...local }] });
    loaded.mockRejectedValue(new Error('offline'));
    h.emit(event('status', { isRunning: true }, { source }));
    h.emit(source === 'pi' ? event('done', { usage: usage('pi') }, { source }) : claudeDone(1));
    await microtasks();
    expect(effects.fn('recordTurnUsageOnMessage')).toHaveBeenCalledWith(expect.objectContaining({
      turnUsageDetails: expect.objectContaining({ providerId: 'team-source', billingSource: 'unknown' }),
    }));
    for (const name of ['recordTurnSpend', 'recordSessionTurnSpend', 'recordSchedulerTurnCost'])
      expect(effects.fn(name), name).not.toHaveBeenCalled();
    await h.dispose();
  });

  it.each(['arrives', 'fails'] as const)('files borrowed Pi receipts once the lending computer catalog %s', async outcome => {
    const h = harness(undefined, 'pi');
    borrow(h, 'second-claude', 'subscription');
    const writes = vi.fn<(name: string, rows: PiUsageWrite[]) => Promise<{ changed: boolean }>>(async () => ({ changed: true }));
    effects.fn('getDbClient').mockReturnValue({ tx: writes, queryOne: async () => null });
    let settle!: () => void;
    loaded.mockImplementation(deviceId => new Promise<void>((resolve, reject) => {
      settle = () => {
        if (outcome === 'fails') return reject(new Error('offline'));
        rememberDeviceProviders(deviceId, [borrowedView('second-claude',
          { source: 'user', auth: { method: 'oauth', native: 'claude' }, access: { kind: 'subscription' } })]);
        resolve();
      };
    }));
    const receiptUsage = { ...usage('pi'), settlementId: 'borrowed', receipts: [{ ...segment, recordedAt: Date.now(), id: 'pi:1' }] };
    h.emit(event('status', { isRunning: true }, { source: 'pi' }));
    h.emit(event('account_usage', { type: 'pi/request_usage', usage: receiptUsage }, { source: 'pi' }));
    await microtasks();
    expect(writes).not.toHaveBeenCalled();
    settle();
    await flushSessionPiTurnUsage();
    h.emit(event('done', { usage: receiptUsage }, { source: 'pi' }));
    await flushSessionPiTurnUsage();
    expect(loaded).toHaveBeenCalledOnce();
    const rows = writes.mock.calls.flatMap(call => call[1]);
    expect(rows.every(row => row.actualCost === false)).toBe(true);
    if (outcome === 'arrives') {
      expect(new Set(rows.map(row => row.model))).toEqual(new Set([expect.stringContaining('#billing=subscription')]));
      expect(rows.some(row => (row.amount ?? 0) > 0)).toBe(true);
    } else {
      expect(rows.every(row => row.amount === 0 && !row.pricingPayload && !row.model.includes('#billing='))).toBe(true);
    }
    await h.dispose();
  });

  it.each([
    ['claude-code', 'arrives'], ['pi', 'arrives'], ['claude-code', 'never answers'], ['pi', 'never answers'],
  ] as const)('settles every record of a %s turn from one decision when the catalog %s after the turn ended', async (source, outcome) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const h = harness(undefined, source);
      borrow(h, 'second-claude', 'subscription');
      const writes = vi.fn<(name: string, rows: PiUsageWrite[]) => Promise<{ changed: boolean }>>(async () => ({ changed: true }));
      effects.fn('getDbClient').mockReturnValue({ tx: writes, queryOne: async () => null });
      const answer = (deviceId: string) => rememberDeviceProviders(deviceId, [borrowedView('second-claude',
        { source: 'user', auth: { method: 'oauth', native: 'claude' }, access: { kind: 'subscription' } })]);
      let arrive!: () => void;
      loaded.mockImplementation(deviceId => new Promise<void>(resolve => { arrive = () => { answer(deviceId); resolve(); }; }));
      const receipts = (id: string) => ({ ...usage('pi'), settlementId: 'late', receipts: [{ ...segment, recordedAt: Date.now(), id }] });
      h.emit(event('status', { isRunning: true }, { source }));
      h.emit(source === 'pi' ? event('done', { usage: receipts('pi:1') }, { source }) : claudeDone(1));
      await microtasks();
      for (const name of ['recordSchedulerTurnCost', 'recordTurnUsageOnMessage', 'recordModelTurnUsage'])
        expect(effects.fn(name), name).not.toHaveBeenCalled();
      expect(writes).not.toHaveBeenCalled();
      if (outcome === 'arrives') arrive();
      else {
        await vi.advanceTimersByTimeAsync(30_000);
        arrive();
      }
      await microtasks();
      await flushSessionPiTurnUsage();
      if (source === 'pi') {
        h.emit(event('account_usage', { type: 'pi/request_usage', usage: receipts('pi:2') }, { source }));
        await flushSessionPiTurnUsage();
      }
      const subscription = outcome === 'arrives';
      const details = expect.objectContaining({ providerId: 'second-claude', billingSource: subscription ? 'subscription' : 'unknown' });
      expect(effects.fn(subscription ? 'recordSchedulerTurnCost' : 'recordTurnUsageOnMessage'))
        .toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ turnUsageDetails: details }));
      expect(effects.fn(subscription ? 'recordTurnUsageOnMessage' : 'recordSchedulerTurnCost')).not.toHaveBeenCalled();
      const rows = writes.mock.calls.flatMap(call => call[1]);
      expect(rows.length > 0).toBe(source === 'pi');
      expect(rows.every(row => row.model.includes('#billing=subscription') === subscription && !row.actualCost)).toBe(true);
      expect(effects.fn('recordTurnSpend')).not.toHaveBeenCalled();
      expect(loaded).toHaveBeenCalledOnce();
      await h.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the turn decision for a Pi receipt that arrives after the turn ended', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const h = harness(undefined, 'pi');
      borrow(h, 'second-claude', 'api');
      const writes = vi.fn<(name: string, rows: PiUsageWrite[]) => Promise<{ changed: boolean }>>(async () => ({ changed: true }));
      effects.fn('getDbClient').mockReturnValue({ tx: writes, queryOne: async () => null });
      loaded.mockImplementationOnce(() => new Promise<void>(() => undefined));
      loaded.mockImplementation(async deviceId => rememberDeviceProviders(deviceId, [borrowedView('second-claude',
        { source: 'user', auth: { method: 'oauth', native: 'claude' }, access: { kind: 'subscription' } })]));
      const receipts = (id: string) => ({ ...usage('pi'), settlementId: 'after-done', receipts: [{ ...segment, recordedAt: Date.now(), id }] });
      h.emit(event('status', { isRunning: true }, { source: 'pi' }));
      h.emit(event('done', { usage: receipts('pi:1') }, { source: 'pi' }));
      h.emit(event('account_usage', { type: 'pi/request_usage', usage: receipts('pi:2') }, { source: 'pi' }));
      await microtasks();
      rememberDeviceProviders(loaded.mock.calls[0][0], [borrowedView('second-claude',
        { source: 'user', auth: { method: 'apiKey' }, access: { kind: 'api' } })]);
      await vi.advanceTimersByTimeAsync(30_000);
      await flushSessionPiTurnUsage();
      const rows = writes.mock.calls.flatMap(call => call[1]);
      expect([...new Set(rows.map(row => row.receiptId))].sort()).toEqual(['pi:1', 'pi:2']);
      expect(rows.some(row => row.model.includes('#billing=subscription'))).toBe(false);
      expect(effects.fn('recordTurnUsageOnMessage')).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ turnUsageDetails: expect.objectContaining({ billingSource: 'provider' }) }));
      await h.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses the lending computer catalog that arrives while the turn is running', async () => {
    const h = harness(undefined, 'claude-code');
    borrow(h, 'team-api', 'api');
    loaded.mockImplementation(async deviceId => rememberDeviceProviders(deviceId, [
      borrowedView('team-api', { source: 'user', auth: { method: 'apiKey' }, access: { kind: 'api' } }),
    ]));
    h.emit(event('status', { isRunning: true }, { source: 'claude-code' }));
    await microtasks();
    h.emit(claudeDone(1));
    await microtasks();
    expect(loaded).toHaveBeenCalledExactlyOnceWith('lender');
    expect(effects.fn('recordSchedulerTurnCost')).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      money: expect.objectContaining({ kind: 'actual-cost' }),
      turnUsageDetails: expect.objectContaining({ billingSource: 'provider', providerName: 'Borrowed team-api' }),
    }));
    await h.dispose();
  });

  it.each(['remoteHostId', 'agentDeviceId'] as const)('counts only SSH Claude per-model deltas in product usage (%s)', async location => {
    const h = harness();
    pricing(false);
    Object.defineProperty(h.session, location, { value: 'remote-computer' });
    h.emit(event('done', {
      total_cost_usd: 0, modelUsageCumulativeStartsAtZero: true,
      modelUsage: { 'claude-opus-5-5': { inputTokens: 100, outputTokens: 20, costUSD: 0 } },
    }, { source: 'claude-code' }));
    await microtasks();
    expect(effects.fn('recordModelTurnUsage')).toHaveBeenCalledWith(expect.objectContaining({
      model: 'claude-opus-5-5', inputTokensDelta: 100, outputTokensDelta: 20,
      attribution: location === 'remoteHostId' ? { provider: 'unknown', billingSource: 'unknown' } : undefined,
    }));
    await h.dispose();
  });

  it.each(['authorized', 'legacy', 'unbound', 'different task', 'different source', 'missing price', 'gateway mode', 'API pool member', 'invalid currency'] as const)(
    'settles the shared Codex message against its own executor receipt (%s)', async scenario => {
      const h = harness();
      pricing(true);
      const device = 'share:fixture';
      Object.defineProperty(h.session, 'agentDeviceId', { value: device });
      const provider = 'openai-owner-account';
      effects.fn('getCodexProviderSubscriptionValuePrice').mockReturnValue(scenario === 'missing price' ? undefined : {
        providerId: provider, modelId: segment.model, source: 'user-override', currency: 'CNY',
        inputPerMtok: 1, outputPerMtok: 2, cacheReadPerMtok: 3, cacheCreatePerMtok: 4,
      });
      const turn = {
        ...usage('codex'), cacheCreationTokens: 4, segments: [{ ...segment, cacheCreateTokens: 4 }],
        execution: { providerId: 'openai', model: segment.model, credentialMode: scenario === 'gateway mode' ? 'gateway-key' : 'oauth-bearer' },
      };
      const model = { id: segment.model, name: segment.model, contextWindow: 128000, efforts: [], defaultEffort: null };
      const view: ProviderView = { id: provider, name: 'Shared account', agents: ['codex'], connected: true, auth: { method: 'oauth', native: 'codex' },
        source: 'user', routing: {}, models: { codex: [model] } };
      effects.fn('getSessionProvider').mockImplementation(id => id === 'executor-task' ? provider : 'openai');
      const bind = createGuestProviderRouteBinder({
        readProviders: async () => [view], guestAccess: () => ({ memberId: 'member', providerId: provider }),
        providerAllowed: () => true, ownerAllowed: () => false,
        modelAccess: { allows: () => true, read: () => ({ models: null, providerModels: null }) },
      });
      const binding = await bind({ controller: providerShareGuestPeer('fixture', 'member', 'device'), kind: 'codex',
        providerId: provider, hostSessionId: 'executor-task', sessionId: 'task', isCurrent: () => true });
      const release = scenario === 'API pool member'
        ? bindPoolExecutionRoute('executor-task', { providerId: provider, connectionId: 'api-account',
            assertCurrent() {}, captureTurnRejection: () => undefined })
        : registerSessionSubscriptionAccount('executor-task', { id: 'native', configDir: 'fixture',
        sharedProviderId: scenario === 'different source' ? 'other' : provider,
        assertCurrent() {}, readState: async () => ({ authenticated: true }),
      });
      let receipt;
      try { receipt = binding?.estimateTurn?.(event('done', { usage: turn })); }
      finally { release(); binding?.release(); }
      const value = scenario === 'invalid currency' ? { ...receipt, currency: 'unknown' } : receipt;
      const raw = event('done', JSON.parse(JSON.stringify({ usage: turn, sharedTurnValue: scenario === 'legacy' ? undefined : value })),
        scenario === 'authorized' ? { turnContinuationId: 1, sessionTurnGeneration: 7 } : {});
      h.emit(scenario === 'unbound' ? raw : acceptSharedTurnValue(raw, scenario === 'different task' ? 'other' : 'task', device));
      await microtasks();
      expect(effects.fn('recordModelTurnUsage')).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        money: undefined, inputTokensDelta: 100, outputTokensDelta: 20, cacheReadTokensDelta: 10, cacheCreateTokensDelta: 4,
      }));
      expect(effects.fn('recordSessionTurnTokens')).toHaveBeenCalledExactlyOnceWith('task', 134);
      if (scenario === 'authorized') {
        const money = { amount: 186 / 1_000_000, kind: 'value-estimate', currency: 'CNY', approximate: true };
        expect(effects.fn('recordSchedulerTurnCost')).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          clientId: 'assistant-row', money, requireMessage: true, actualAmounts: [], estimatedAmounts: [money],
        }));
        effects.fn('consumeLastAssistantPersistId').mockReturnValue(undefined);
        const finish = () => event('done', { usage: turn, sharedTurnValue: value }, { sessionTurnGeneration: 7 });
        h.emit(acceptSharedTurnValue(event('done', { usage: turn }, { turnContinuationId: 2, sessionTurnGeneration: 7 }), 'task', device));
        await microtasks();
        expect(effects.fn('recordSchedulerTurnCost')).toHaveBeenLastCalledWith(expect.objectContaining({
          clientId: 'assistant-row', money, estimatedAmounts: [money],
          turnUsageDetails: expect.objectContaining({ totalTokens: 268 }),
        }));
        h.emit(acceptSharedTurnValue(finish(), 'task', device));
        await microtasks();
        expect(effects.fn('recordSchedulerTurnCost')).toHaveBeenLastCalledWith(expect.objectContaining({
          clientId: 'assistant-row', money: { ...money, amount: money.amount * 2 },
          turnUsageDetails: expect.objectContaining({ totalTokens: 402, cacheReadTokens: 30, cacheCreateTokens: 12 }),
        }));
        h.emit(acceptSharedTurnValue({ ...finish(), sessionTurnGeneration: 8 }, 'task', device));
        await microtasks();
        expect(effects.fn('recordSchedulerTurnCost')).toHaveBeenLastCalledWith(expect.objectContaining({
          clientId: undefined, money, requireMessage: true,
        }));
      } else {
        expect(effects.fn('recordSchedulerTurnCost')).not.toHaveBeenCalled();
        expect(effects.fn('recordTurnUsageOnMessage')).toHaveBeenCalledOnce();
      }
      expect(effects.fn('recordSessionTurnSpend')).not.toHaveBeenCalled();
      expect(effects.fn('recordTurnSpend')).not.toHaveBeenCalled();
      await h.dispose();
    },
  );

  it.each(([
    ['agentDeviceId', 'remote-computer', 'openai', 'test-model'],
    ['agentDeviceId', 'share:example', 'xd', 'codex/test-model'],
    ['agentDeviceId', 'remote-computer', 'custom-api', 'test-model'],
    ['agentDeviceId', 'remote-computer', 'xai', 'xai/grok-4.6'],
    ['remoteHostId', 'ssh-host', 'openai', 'test-model'],
  ] as const).flatMap(row => ['env-key', 'oauth-bearer'].map(auth => [...row, auth] as const)))(
    'keeps remote Codex billing unknown (%s, %s, %s, %s, local %s)',
    async (location, remoteId, providerId, model, auth) => {
      const h = harness();
      pricing(false);
      Object.defineProperty(h.session, location, { value: remoteId });
      effects.fn('getSessionProvider').mockReturnValue(providerId);
      effects.fn('getCodexProxyAuthInjection').mockReturnValue(auth);
      effects.fn('readClaudeApiKey').mockReturnValue('test-key');
      effects.fn('getActiveCatalog').mockReturnValue({ providers: [
        { id: providerId, auth: { method: 'oauth' }, access: { kind: 'subscription' } },
      ] });
      h.deps.readSessionModelForUsage.mockResolvedValue(model);
      h.emit(event('done', { usage: usage('codex') }, {
        turnOrigin: { kind: 'scheduler', scheduleId: 'test-schedule', scheduleName: 'Test', runId: 'test-run' },
      }));
      await microtasks();
      expect(effects.fn('recordSessionTurnTokens')).toHaveBeenCalledWith('task', 130);
      expect(effects.fn('recordModelTurnUsage')).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        model, money: undefined, inputTokensDelta: 100, outputTokensDelta: 20, cacheReadTokensDelta: 10,
        attribution: location === 'remoteHostId'
          ? { provider: 'unknown', billingSource: 'unknown', modelUnconfirmed: true }
          : undefined,
      }));
      expect(effects.fn('recordTurnUsageOnMessage')).toHaveBeenCalledWith(expect.objectContaining({
        clientId: 'assistant-row',
        turnUsageDetails: expect.objectContaining({ providerId, billingSource: 'unknown', totalTokens: 130 }),
      }));
      for (const name of ['recordTurnSpend', 'recordSessionTurnSpend', 'recordSchedulerTurnCost',
        'getCodexProxyAuthInjection', 'readClaudeApiKey', 'getGatewayModelPricingForModel',
        'getReferenceModelPricing', 'triggerClaudeAccountUsageRefresh',
        'triggerClaudeSubscriptionUsageRefresh', 'triggerXaiSubscriptionUsageRefresh']) {
        expect(effects.fn(name), name).not.toHaveBeenCalled();
      }
      await h.dispose();
    },
  );

  it.each(['agentDeviceId', 'remoteHostId'] as const)(
    'retains remote Codex tokens without local quota fallback when model lookup rejects (%s)', async location => {
      const h = harness();
      pricing(false);
      Object.defineProperty(h.session, location, { value: 'remote-computer' });
      effects.fn('readClaudeApiKey').mockReturnValue('test-key');
      h.deps.readSessionModelForUsage.mockRejectedValue(new Error('model unavailable'));
      h.emit(event('done', { usage: { promptTokens: 100, completionTokens: 20, cachedTokens: 10 } }));
      await microtasks();
      expect(effects.fn('recordModelTurnUsage')).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        model: 'unknown', money: undefined, inputTokensDelta: 100, outputTokensDelta: 20,
      }));
      expect(effects.fn('recordTurnUsageOnMessage')).toHaveBeenCalledWith(expect.objectContaining({
        turnUsageDetails: expect.objectContaining({ providerId: 'xd', billingSource: 'unknown', totalTokens: 130 }),
      }));
      expect(effects.fn('triggerClaudeAccountUsageRefresh')).not.toHaveBeenCalled();
      expect(effects.fn('readClaudeApiKey')).not.toHaveBeenCalled();
      expect(effects.fn('recordSchedulerTurnCost')).not.toHaveBeenCalled();
      await h.dispose();
    },
  );

  it.each(['available', 'unavailable'] as const)('preserves scheduled Codex usage with a %s quote', async (quote) => {
    const h = harness();
    pricing(false);
    const pendingPrice = deferred<unknown>();
    effects.fn('getGatewayModelPricingForModel').mockReturnValue(pendingPrice.promise);
    if (quote === 'unavailable') effects.fn('getModelPriceQuote').mockReturnValue(undefined);
    const turnOrigin = { kind: 'scheduler', scheduleId: 'test-schedule', scheduleName: 'Test', runId: 'test-run' } as const;
    h.emit(event('done', { usage: { ...usage('codex'), reasoningTokens: 5 } }, { turnOrigin }));
    await microtasks();
    expect(effects.fn('recordSessionTurnTokens')).toHaveBeenCalledExactlyOnceWith('task', 130);
    expect(effects.fn('recordModelTurnUsage')).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      model: 'test-model#billing=api', money: undefined,
      inputTokensDelta: 100, outputTokensDelta: 20, cacheReadTokensDelta: 10, cacheCreateTokensDelta: 0,
    }));
    expect(effects.fn('rebroadcastCodexTodayUsage')).toHaveBeenCalledOnce();
    expect(effects.fn('recordTurnSpend')).not.toHaveBeenCalled();
    expect(effects.fn('recordSchedulerTurnCost')).not.toHaveBeenCalled();
    pendingPrice.resolve({});
    await microtasks();
    if (quote === 'unavailable') {
      expect(effects.fn('recordTurnUsageOnMessage')).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        sessionId: 'task', clientId: 'assistant-row', turnOrigin,
        turnUsageDetails: expect.objectContaining({ totalTokens: 130 }),
      }));
      expect(effects.fn('recordSchedulerTurnCost')).not.toHaveBeenCalled();
      expect(effects.fn('recordTurnSpend')).not.toHaveBeenCalled();
      await h.dispose();
      return;
    }
    expect(effects.fn('recordModelTurnUsage')).toHaveBeenCalledTimes(2);
    expect(effects.fn('recordModelTurnUsage')).toHaveBeenLastCalledWith(expect.objectContaining({
      model: 'test-model#billing=api', money: expect.objectContaining({ kind: 'actual-cost' }),
      inputTokensDelta: 0, outputTokensDelta: 0, cacheReadTokensDelta: 0, cacheCreateTokensDelta: 0,
    }));
    expect(effects.fn('recordSessionTurnTokens')).toHaveBeenCalledOnce();
    expect(effects.fn('recordTurnSpend')).toHaveBeenCalledOnce();
    expect(effects.fn('recordSessionTurnSpend')).toHaveBeenCalledOnce();
    expect(effects.fn('recordSchedulerTurnCost')).toHaveBeenCalledWith(expect.objectContaining({
      clientId: 'assistant-row', turnOrigin, money: expect.objectContaining({ kind: 'actual-cost' }),
    }));
    await h.dispose();
  });

  it.each(['test-model', 'codex/gpt-5.5'])(
    'keeps Codex money with served-model token rows (selected %s)', async selected => {
      const h = harness();
      pricing(false);
      h.emit(event('done', { usage: {
        promptTokens: 200, completionTokens: 40, cachedTokens: 20,
        execution: { model: selected, providerId: 'xd', credentialMode: 'gateway-key' },
        segments: [{ ...segment, model: 'served-a' }, { ...segment, model: 'served-b' }],
      } }));
      await microtasks();
      for (const model of ['served-a', 'served-b']) {
        expect(effects.fn('recordModelTurnUsage')).toHaveBeenCalledWith(expect.objectContaining({
          model: `${model}#billing=api`, inputTokensDelta: 100,
        }));
        expect(effects.fn('recordModelTurnUsage')).toHaveBeenCalledWith(expect.objectContaining({
          model: `${model}#billing=api`, inputTokensDelta: 0,
          money: expect.objectContaining({ amount: 0.000141 }),
        }));
        expect(effects.fn('getModelPriceQuote')).toHaveBeenCalledWith(expect.anything(), 'xd',
          selected.startsWith('codex/') ? selected : model);
      }
      expect(effects.fn('recordSchedulerTurnCost')).toHaveBeenCalledWith(expect.objectContaining({
        money: expect.objectContaining({ amount: 0.000282 }),
        turnUsageDetails: expect.objectContaining({ perModelCost: [
          expect.objectContaining({ model: 'served-a' }), expect.objectContaining({ model: 'served-b' }),
        ] }),
      }));
      await h.dispose();
    },
  );

  it.each(['byok-openai-codex/gpt-6.1-sol', undefined] as const)('prices BYOK Codex using request model or legacy pricing fallback (%s)', async (segmentRequestModel) => {
    const h = harness();
    pricing(false);
    const providerId = 'byok-openai-codex';
    const requestModel = `${providerId}/gpt-6.1-sol`;
    const quote = {
      providerId, modelId: requestModel, currency: 'USD', source: 'provider-reference', approximate: true,
      inputPerMtok: 1, outputPerMtok: 2, cacheReadPerMtok: 0.1,
    };
    effects.fn('getSessionProvider').mockReturnValue(providerId);
    effects.fn('isUserProviderSession').mockReturnValue(true);
    effects.fn('getReferenceModelPricing').mockReturnValue({ [providerId]: { [requestModel]: quote } });
    effects.fn('getModelPriceQuote').mockImplementation((_pricing, provider, model) =>
      provider === providerId && model === requestModel ? quote : undefined);
    try {
      h.emit(event('done', { usage: {
        promptTokens: 100, completionTokens: 20, cachedTokens: 10,
        execution: { model: requestModel, providerId, credentialMode: 'provider-oauth' },
        segments: [{ ...segment, model: 'gpt-6.1-sol', ...(segmentRequestModel ? { requestModel: segmentRequestModel } : {}) }],
      } }));
      await microtasks();
      expect(effects.fn('getModelPriceQuote')).toHaveBeenCalledWith(expect.anything(), providerId, requestModel, 'codex');
      expect(effects.fn('recordModelTurnUsage')).toHaveBeenCalledWith(expect.objectContaining({
        model: 'gpt-6.1-sol#billing=api', inputTokensDelta: 100,
      }));
      const details = effects.fn('recordSchedulerTurnCost').mock.calls.at(-1)?.[0]?.turnUsageDetails;
      expect(details?.perModelTokens).toEqual([expect.objectContaining({ model: 'gpt-6.1-sol' })]);
      expect(details?.perModelTokens?.[0]).not.toHaveProperty('requestModel');
      expect(effects.fn('recordSchedulerTurnCost')).toHaveBeenCalledWith(expect.objectContaining({
        money: expect.objectContaining({ amount: 0.000141, kind: 'value-estimate' }),
      }));
    } finally {
      await h.dispose();
    }
  });

  it.each([
    ['missing', undefined],
    ['inconsistent', [{ inputTokens: 100, outputTokens: 20, cacheReadTokens: 10, cacheCreateTokens: 0,
      model: 'gpt-6.1-sol', requestModel: 'byok-openai-codex/gpt-6.1-sol' }]],
  ] as const)('prices BYOK Codex aggregate tokens when segments are %s', async (_case, segments) => {
    const h = harness();
    pricing(false);
    const providerId = 'byok-openai-codex';
    const requestModel = `${providerId}/gpt-6.1-sol`;
    const quote = { providerId, modelId: requestModel, currency: 'USD', source: 'provider-reference',
      approximate: true, inputPerMtok: 1, outputPerMtok: 2, cacheReadPerMtok: 0.1 };
    effects.fn('getSessionProvider').mockReturnValue(providerId);
    effects.fn('isUserProviderSession').mockReturnValue(true);
    effects.fn('getModelPriceQuote').mockImplementation((_pricing, provider, model) =>
      provider === providerId && model === requestModel ? quote : undefined);
    try {
      h.emit(event('done', { usage: {
        promptTokens: 110, completionTokens: 20, cachedTokens: 10,
        execution: { model: requestModel, providerId, credentialMode: 'provider-oauth' },
        ...(segments ? { segments } : {}),
      } }));
      await microtasks();
      expect(effects.fn('getModelPriceQuote')).toHaveBeenCalledWith(expect.anything(), providerId, requestModel, 'codex');
      expect(effects.fn('recordSchedulerTurnCost')).toHaveBeenCalledWith(expect.objectContaining({
        money: expect.objectContaining({ kind: 'value-estimate' }),
        turnUsageDetails: expect.objectContaining({ perModelCost: [expect.objectContaining({ model: requestModel })] }),
      }));
      expect(effects.fn('recordSchedulerTurnCost').mock.calls[0]?.[0]?.money.amount).toBeCloseTo(0.000151, 9);
    } finally { await h.dispose(); }
  });

  it('prices two BYOK request models separately under one response model', async () => {
    const h = harness();
    pricing(false);
    const providerId = 'byok-openai-codex';
    const first = `${providerId}/model-a`;
    const second = `${providerId}/model-b`;
    effects.fn('getSessionProvider').mockReturnValue(providerId);
    effects.fn('isUserProviderSession').mockReturnValue(true);
    effects.fn('getModelPriceQuote').mockImplementation((_pricing, provider, model) =>
      provider === providerId && (model === first || model === second)
        ? { providerId, modelId: model, currency: 'USD', source: 'provider-reference', approximate: true,
            inputPerMtok: model === first ? 1 : 2, outputPerMtok: model === first ? 2 : 4,
            cacheReadPerMtok: model === first ? 0.1 : 0.2 }
        : undefined);
    try {
      h.emit(event('done', { usage: {
        promptTokens: 200, completionTokens: 40, cachedTokens: 20,
        execution: { model: first, providerId, credentialMode: 'provider-oauth' },
        segments: [
          { ...segment, model: 'served-model', requestModel: first },
          { ...segment, model: 'served-model', requestModel: second },
        ],
      } }));
      await microtasks();
      expect(effects.fn('recordSchedulerTurnCost')).toHaveBeenCalledWith(expect.objectContaining({
        money: expect.objectContaining({ currency: 'USD' }),
        turnUsageDetails: expect.objectContaining({ perModelTokens: [
          expect.objectContaining({ model: 'served-model', inputTokens: 200 }),
        ] }),
      }));
      expect(effects.fn('recordSchedulerTurnCost').mock.calls[0]?.[0]?.money.amount).toBeCloseTo(0.000423);
      expect(effects.fn('getModelPriceQuote')).toHaveBeenCalledWith(expect.anything(), providerId, first, 'codex');
      expect(effects.fn('getModelPriceQuote')).toHaveBeenCalledWith(expect.anything(), providerId, second, 'codex');
    } finally { await h.dispose(); }
  });

  it('does not show a partial BYOK turn estimate when a different response model has no price', async () => {
    const h = harness();
    pricing(false);
    const providerId = 'byok-openai-codex';
    const pricedModel = `${providerId}/model-a`;
    const unpricedModel = `${providerId}/model-b`;
    effects.fn('getSessionProvider').mockReturnValue(providerId);
    effects.fn('isUserProviderSession').mockReturnValue(true);
    effects.fn('getModelPriceQuote').mockImplementation((_pricing, provider, model) =>
      provider === providerId && model === pricedModel
        ? { providerId, modelId: pricedModel, currency: 'USD', source: 'provider-reference', approximate: true,
            inputPerMtok: 1, outputPerMtok: 2, cacheReadPerMtok: 0.1 }
        : undefined);
    try {
      h.emit(event('done', { usage: {
        promptTokens: 200, completionTokens: 40, cachedTokens: 20,
        execution: { model: pricedModel, providerId, credentialMode: 'provider-oauth' },
        segments: [
          { ...segment, model: 'served-a', requestModel: pricedModel },
          { ...segment, model: 'served-b', requestModel: unpricedModel },
        ],
      } }));
      await microtasks();
      expect(effects.fn('getModelPriceQuote')).toHaveBeenCalledWith(expect.anything(), providerId, pricedModel, 'codex');
      expect(effects.fn('getModelPriceQuote')).toHaveBeenCalledWith(expect.anything(), providerId, unpricedModel, 'codex');
      expect(effects.fn('recordSchedulerTurnCost')).not.toHaveBeenCalled();
      expect(effects.fn('recordTurnUsageOnMessage')).toHaveBeenCalled();
    } finally { await h.dispose(); }
  });

  it('looks up a BYOK Codex incremental receipt by request model', async () => {
    const h = harness();
    pricing(false);
    const providerId = 'byok-openai-codex';
    const requestModel = `${providerId}/gpt-6.1-sol`;
    const quote = { providerId, modelId: requestModel, currency: 'USD', source: 'provider-reference',
      approximate: true, inputPerMtok: 1, outputPerMtok: 2, cacheReadPerMtok: 0.1 };
    effects.fn('getSessionProvider').mockReturnValue(providerId);
    effects.fn('isUserProviderSession').mockReturnValue(true);
    effects.fn('getModelPriceQuote').mockImplementation((_pricing, provider, model) =>
      provider === providerId && model === requestModel ? quote : undefined);
    try {
      h.emit(event('account_usage', { type: 'codex/usage_receipt', usage: {
        promptTokens: 100, completionTokens: 20, cachedTokens: 10,
        execution: { model: requestModel, providerId, credentialMode: 'provider-oauth' },
        segments: [{ ...segment, id: 'byok-receipt:1', model: 'gpt-6.1-sol', requestModel }],
      } }, { source: 'codex' }));
      await microtasks();
      expect(effects.fn('getModelPriceQuote')).toHaveBeenCalledWith(expect.anything(), providerId, requestModel, 'codex');
      expect(effects.fn('recordModelTurnUsage')).toHaveBeenCalledWith(expect.objectContaining({
        model: 'gpt-6.1-sol#billing=api', inputTokensDelta: 100,
      }));
    } finally { await h.dispose(); }
  });

  it('includes a BYOK child receipt in its parent turn estimate once', async () => {
    const h = harness();
    pricing(false);
    const providerId = 'byok-openai-codex';
    const requestModel = `${providerId}/gpt-6.1-sol`;
    const execution = { model: requestModel, providerId, credentialMode: 'provider-oauth' };
    const root = { ...segment, id: 'codex:1:1', model: 'served-model', requestModel };
    const child = { ...segment, id: 'codex-child:1:2', model: 'served-model', requestModel,
      inputTokens: 300, outputTokens: 40, cacheReadTokens: 50 };
    effects.fn('getSessionProvider').mockReturnValue(providerId);
    effects.fn('isUserProviderSession').mockReturnValue(true);
    effects.fn('getModelPriceQuote').mockImplementation((_pricing, provider, model) =>
      provider === providerId && model === requestModel
        ? { providerId, modelId: requestModel, currency: 'USD', source: 'provider-reference',
            approximate: true, inputPerMtok: 1, outputPerMtok: 2, cacheReadPerMtok: 0.1 }
        : undefined);
    try {
      h.emit(event('account_usage', { type: 'codex/usage_receipt', usage: {
        execution, promptTokens: 100, completionTokens: 20, cachedTokens: 10, segments: [root],
      } }));
      h.emit(event('account_usage', { type: 'codex/usage_receipt', isSubagent: true,
        rootTurnId: 'root-turn', usage: {
          execution, promptTokens: 300, completionTokens: 40, cachedTokens: 50, segments: [child],
        } }));
      h.emit(event('done', { raw: { id: 'root-turn' }, usage: {
        execution, promptTokens: 100, completionTokens: 20, cachedTokens: 10, segments: [root],
      } }));
      await microtasks();
      expect(effects.fn('recordSchedulerTurnCost')).toHaveBeenCalledTimes(1);
      expect(effects.fn('recordSchedulerTurnCost').mock.calls[0]?.[0]?.money.amount).toBeCloseTo(0.000526, 9);
      const details = effects.fn('recordSchedulerTurnCost').mock.calls[0]?.[0]?.turnUsageDetails;
      expect(details).toMatchObject({ inputTokens: 400, outputTokens: 60, cacheReadTokens: 60,
        totalTokens: 520, perModelTokens: [{ model: 'served-model', inputTokens: 400,
          outputTokens: 60, cacheReadTokens: 60 }] });
      expect(details?.perModelCost).toHaveLength(1);
      expect(details?.perModelCost?.[0]).toMatchObject({ model: 'served-model',
        money: { amount: 0.000526 }, providerId, billingSource: 'provider' });
      expect(effects.fn('recordModelTurnUsage').mock.calls
        .filter(([row]) => row.inputTokensDelta > 0)).toHaveLength(2);
    } finally { await h.dispose(); }
  });

  function byokChildTurn(h: ReturnType<typeof harness>) {
    pricing(false);
    const providerId = 'byok-openai-codex';
    const requestModel = `${providerId}/gpt-6.1-sol`;
    const execution = { model: requestModel, providerId, credentialMode: 'provider-oauth' };
    const root = { ...segment, id: 'codex:1:1', model: 'served-model', requestModel };
    effects.fn('getSessionProvider').mockReturnValue(providerId);
    effects.fn('isUserProviderSession').mockReturnValue(true);
    effects.fn('getModelPriceQuote').mockImplementation((_pricing, provider, model) =>
      provider === providerId && model === requestModel
        ? { providerId, modelId: requestModel, currency: 'USD', source: 'provider-reference',
            approximate: true, inputPerMtok: 1, outputPerMtok: 2, cacheReadPerMtok: 0.1 }
        : undefined);
    const emitChild = (id: string, rootTurnId = 'root-turn', model = requestModel, responseModel = 'served-model') => {
      h.emit(event('account_usage', { type: 'codex/usage_receipt', isSubagent: true, rootTurnId, usage: {
        execution, promptTokens: 300, completionTokens: 40, cachedTokens: 50,
        segments: [{ ...segment, id, model: responseModel, requestModel: model,
          inputTokens: 300, outputTokens: 40, cacheReadTokens: 50 }],
      } }));
    };
    const emitDone = (rootTurnId = 'root-turn') => {
      h.emit(event('done', { raw: { id: rootTurnId }, usage: {
        execution, promptTokens: 100, completionTokens: 20, cachedTokens: 10, segments: [root],
      } }));
    };
    return { emitChild, emitDone, execution, root, requestModel };
  }

  it('adds a late BYOK child receipt only to its matching completed turn', async () => {
    const h = harness();
    const { emitChild, emitDone } = byokChildTurn(h);
    try {
      emitDone();
      await microtasks();
      emitChild('codex-child:1:2', 'other-turn');
      await microtasks();
      expect(effects.fn('recordSchedulerTurnCost')).toHaveBeenCalledTimes(1);
      emitChild('codex-child:1:3');
      await microtasks();
      const calls = effects.fn('recordSchedulerTurnCost').mock.calls;
      expect(calls).toHaveLength(2);
      expect(calls[1]?.[0]).toMatchObject({ clientId: 'assistant-row', requireMessage: true });
      expect(calls[1]?.[0]?.money.amount).toBeCloseTo(0.000526, 9);
      expect(calls[1]?.[0]?.turnUsageDetails).toMatchObject({ totalTokens: 520,
        perModelCost: [{ model: 'served-model', money: { amount: 0.000526 } }] });
      emitChild('codex-child:1:3');
      await microtasks();
      expect(effects.fn('recordSchedulerTurnCost')).toHaveBeenCalledTimes(2);
    } finally { await h.dispose(); }
  });

  it('adds multiple BYOK child receipts without counting the root receipt again', async () => {
    const h = harness();
    const { emitChild, emitDone, execution, root } = byokChildTurn(h);
    try {
      h.emit(event('account_usage', { type: 'codex/usage_receipt', usage: {
        execution, promptTokens: 100, completionTokens: 20, cachedTokens: 10, segments: [root],
      } }));
      emitChild('codex-child:1:2');
      emitChild('codex-child:1:3');
      emitDone();
      await microtasks();
      expect(effects.fn('recordSchedulerTurnCost')).toHaveBeenCalledTimes(1);
      expect(effects.fn('recordSchedulerTurnCost').mock.calls[0]?.[0]?.money.amount).toBeCloseTo(0.000911, 9);
      const details = effects.fn('recordSchedulerTurnCost').mock.calls[0]?.[0]?.turnUsageDetails;
      expect(details).toMatchObject({ totalTokens: 910, perModelCost: [{ model: 'served-model' }] });
      expect(details?.perModelCost?.[0]?.money.amount).toBeCloseTo(0.000911, 9);
      expect(effects.fn('recordModelTurnUsage').mock.calls.filter(([row]) => row.inputTokensDelta > 0)).toHaveLength(3);
    } finally { await h.dispose(); }
  });

  it('keeps another child response model in separate token and cost rows', async () => {
    const h = harness();
    const { emitChild, emitDone, requestModel } = byokChildTurn(h);
    try {
      emitChild('codex-child:1:2', 'root-turn', requestModel, 'other-served-model');
      emitDone();
      await microtasks();
      const details = effects.fn('recordSchedulerTurnCost').mock.calls[0]?.[0]?.turnUsageDetails;
      expect(details?.perModelTokens).toMatchObject([
        { model: 'served-model', inputTokens: 100 },
        { model: 'other-served-model', inputTokens: 300 },
      ]);
      expect(details?.perModelCost).toMatchObject([
        { model: 'served-model', money: { amount: 0.000141 } },
        { model: 'other-served-model', money: { amount: 0.000385 } },
      ]);
    } finally { await h.dispose(); }
  });

  it('does not show a partial BYOK child subtotal when one child model is unpriced', async () => {
    const h = harness();
    const { emitChild, emitDone } = byokChildTurn(h);
    try {
      emitChild('codex-child:1:2');
      emitChild('codex-child:1:3', 'root-turn', 'byok-openai-codex/unpriced');
      emitDone();
      await microtasks();
      expect(effects.fn('recordSchedulerTurnCost')).toHaveBeenCalledTimes(1);
      expect(effects.fn('recordSchedulerTurnCost').mock.calls[0]?.[0]?.money.amount).toBeCloseTo(0.000141, 9);
      expect(effects.fn('recordSchedulerTurnCost').mock.calls[0]?.[0]?.turnUsageDetails).toMatchObject({
        totalTokens: 130, perModelCost: [{ model: 'served-model', money: { amount: 0.000141 } }],
      });
    } finally { await h.dispose(); }
  });

  it('includes a direct API provider child receipt priced by its response model', async () => {
    const h = harness();
    pricing(false);
    const providerId = 'direct-api-provider';
    const execution = { model: 'selected-model', providerId, credentialMode: 'provider-oauth' };
    effects.fn('getSessionProvider').mockReturnValue(providerId);
    effects.fn('isUserProviderSession').mockReturnValue(true);
    effects.fn('getModelPriceQuote').mockImplementation((_pricing, provider, model) =>
      provider === providerId && model === 'served-model'
        ? { providerId, modelId: model, currency: 'USD', source: 'provider-reference', approximate: true,
            inputPerMtok: 1, outputPerMtok: 2, cacheReadPerMtok: 0.1 }
        : undefined);
    try {
      h.emit(event('account_usage', { type: 'codex/usage_receipt', isSubagent: true,
        rootTurnId: 'root-turn', usage: {
          execution, promptTokens: 300, completionTokens: 40, cachedTokens: 50,
          segments: [{ ...segment, id: 'codex-child:1:2', model: 'served-model',
            inputTokens: 300, outputTokens: 40, cacheReadTokens: 50 }],
        } }));
      h.emit(event('done', { raw: { id: 'root-turn' }, usage: {
        execution, promptTokens: 100, completionTokens: 20, cachedTokens: 10,
        segments: [{ ...segment, id: 'codex:1:1', model: 'served-model' }],
      } }));
      await microtasks();
      expect(effects.fn('recordSchedulerTurnCost')).toHaveBeenCalledTimes(1);
      expect(effects.fn('recordSchedulerTurnCost').mock.calls[0]?.[0]?.money.amount).toBeCloseTo(0.000526, 9);
    } finally { await h.dispose(); }
  });

  it.each([['xd', false], ['openai', true]] as const)(
    'keeps %s child receipt out of the parent message estimate', async (_provider, subscription) => {
      const h = harness();
      pricing(subscription);
      try {
        h.emit(event('account_usage', { type: 'codex/usage_receipt', isSubagent: true,
          rootTurnId: 'root-turn', usage: {
            execution: { model: 'test-model', providerId: subscription ? 'openai' : 'xd',
              credentialMode: subscription ? 'oauth-bearer' : 'gateway-key' },
            promptTokens: 300, completionTokens: 40, cachedTokens: 50,
            segments: [{ ...segment, id: 'codex-child:1:2', inputTokens: 300, outputTokens: 40, cacheReadTokens: 50 }],
          } }));
        h.emit(event('done', { raw: { id: 'root-turn' }, usage: {
          execution: { model: 'test-model', providerId: subscription ? 'openai' : 'xd',
            credentialMode: subscription ? 'oauth-bearer' : 'gateway-key' },
          promptTokens: 100, completionTokens: 20, cachedTokens: 10,
          segments: [{ ...segment, id: 'codex:1:1' }],
        } }));
        await microtasks();
        expect(effects.fn('recordSchedulerTurnCost')).toHaveBeenCalledTimes(1);
        expect(effects.fn('recordSchedulerTurnCost').mock.calls[0]?.[0]?.money.amount).toBeCloseTo(0.000141, 9);
      } finally { await h.dispose(); }
    });

  it('reports BYOK Codex company usage under the response model', async () => {
    const h = harness();
    pricing(false);
    const providerId = 'byok-openai-codex';
    const record = vi.fn();
    effects.fn('getSessionProvider').mockReturnValue(providerId);
    effects.fn('isUserProviderSession').mockReturnValue(true);
    installCompanyUsageCapture(() => record);
    installExecutionReporting({ direct: provider => provider === providerId, available: () => true,
      challenge: () => null, issue: async () => null, redeem: async () => undefined });
    try {
      h.emit(event('status', { isRunning: true }));
      h.emit(event('done', { usage: {
        promptTokens: 100, completionTokens: 20, cachedTokens: 10,
        execution: { model: `${providerId}/gpt-6.1-sol`, providerId, credentialMode: 'provider-oauth' },
        segments: [{ ...segment, model: 'gpt-6.1-sol', requestModel: `${providerId}/gpt-6.1-sol` }],
      } }));
      await microtasks();
      expect(record).toHaveBeenCalledWith([
        { model: 'gpt-6.1-sol', input: 100, output: 20, cacheRead: 10, cacheWrite: 0 },
      ]);
    } finally {
      installCompanyUsageCapture(() => undefined);
      installExecutionReporting(undefined);
      await h.dispose();
    }
  });

  it.each([
    ['legacy', undefined, true],
    ['unmatched', false, true],
    ['confirmed', true, true],
    ['inconsistent totals', true, false],
  ] as const)('keeps Codex actual-model confirmation separate from execution (%s)', async (_name, confirmed, reliable) => {
    const h = harness();
    pricing(false);
    h.emit(event('done', { usage: {
      promptTokens: reliable ? 100 : 101, completionTokens: 20, cachedTokens: 10,
      execution: { model: 'selected-model', providerId: 'xd', credentialMode: 'gateway-key' },
      segments: [{ ...segment, model: 'selected-model', modelConfirmed: confirmed }],
    } }));
    await microtasks();
    const tokenWrite = effects.fn('recordModelTurnUsage').mock.calls.find(([row]) => row.inputTokensDelta > 0)?.[0];
    expect(tokenWrite.inputTokensDelta).toBe(reliable ? 100 : 101);
    expect(tokenWrite.attribution.modelUnconfirmed).toBe(confirmed && reliable ? undefined : true);
    await h.dispose();
  });

  it.each(['done', 'account_usage'] as const)('preserves per-model confirmation for SSH Codex %s', async type => {
    const h = harness(undefined, 'codex');
    try {
      pricing(false);
      Object.defineProperty(h.session, 'remoteHostId', { value: 'ssh-host' });
      h.emit(event(type, {
        type: type === 'account_usage' ? 'codex/usage_receipt' : 'codex/event/task_complete',
        usage: {
          promptTokens: 200, completionTokens: 40, cachedTokens: 20,
          execution: { model: 'selected-model', providerId: 'xd', credentialMode: 'gateway-key' },
          segments: [
            { ...segment, id: 'codex:1:1', model: 'served-model', modelConfirmed: true },
            { ...segment, id: 'codex:1:2', model: 'selected-model', modelConfirmed: false },
          ],
        },
      }, { source: 'codex' }));
      await microtasks();
      const tokenWrites = effects.fn('recordModelTurnUsage').mock.calls
        .map(([row]) => row).filter(row => row.inputTokensDelta > 0);
      expect(tokenWrites).toEqual([
        expect.objectContaining({ model: 'served-model', inputTokensDelta: 100,
          attribution: { provider: 'unknown', billingSource: 'unknown' } }),
        expect.objectContaining({ model: 'selected-model', inputTokensDelta: 100,
          attribution: { provider: 'unknown', billingSource: 'unknown', modelUnconfirmed: true } }),
      ]);
    } finally {
      await h.dispose();
    }
  });

  it('keeps confirmation with each Codex model in a mixed turn', async () => {
    const h = harness();
    pricing(false);
    h.emit(event('done', { usage: {
      promptTokens: 200, completionTokens: 40, cachedTokens: 20,
      execution: { model: 'selected-model', providerId: 'xd', credentialMode: 'gateway-key' },
      segments: [
        { ...segment, model: 'served-model', modelConfirmed: true },
        { ...segment, model: 'selected-model', modelConfirmed: false },
      ],
    } }));
    await microtasks();
    const tokenWrites = effects.fn('recordModelTurnUsage').mock.calls
      .map(([row]) => row).filter(row => row.inputTokensDelta > 0);
    expect(tokenWrites).toEqual([
      expect.objectContaining({ model: 'served-model#billing=api',
        attribution: expect.not.objectContaining({ modelUnconfirmed: true }) }),
      expect.objectContaining({ model: 'selected-model#billing=api',
        attribution: expect.objectContaining({ modelUnconfirmed: true }) }),
    ]);
    await h.dispose();
  });

  it.each(['live', 'replay'] as const)('uses reference overrides for direct Pi subscriptions (%s)', async mode => {
    const h = harness();
    pricing(false);
    const reference = { override: true };
    effects.fn('getReferenceModelPricing').mockReturnValue(reference);
    effects.fn('getCodexProviderSubscriptionValuePrice').mockImplementation((_provider, _model, catalog) => ({
      providerId: 'openai', modelId: 'chatgpt/gpt-5.5', currency: 'USD',
      source: 'user-override', approximate: true, inputPerMtok: catalog === reference ? 10 : 1,
      outputPerMtok: 2, cacheReadPerMtok: 0.1,
    }));
    const writes = vi.fn(async (_name: string, _rows: PiUsageWrite[]) => ({ changed: true }));
    effects.fn('getDbClient').mockReturnValue({ tx: writes, queryOne: async () => null });
    if (mode === 'replay') effects.fn('isLedgerCurrencyKnown').mockReturnValue(false);
    h.emit(event('account_usage', { usage: { settlementId: 'mixed-turn', receipts: [
      { ...segment, id: 'pi:gateway', recordedAt: Date.now() },
      { ...segment, model: 'chatgpt/gpt-5.5', id: 'pi:subscription', recordedAt: Date.now() },
    ] } }, { source: 'pi' }));
    await flushSessionPiTurnUsage();
    if (mode === 'replay') {
      const saved = writes.mock.calls[0][1][1];
      const db = { tx: writes, queryOne: async () => null,
        query: vi.fn(async (_sql, params) => params[0] === 0 ? [{ rowId: 1, sessionId: 'task',
          settlementId: 'mixed-turn', receiptId: saved.receiptId, payload: saved.pricingPayload }] : []),
      } as unknown as DbClient;
      effects.fn('isLedgerCurrencyKnown').mockReturnValue(true);
      effects.fn('getGatewayModelPricing').mockResolvedValue({ xd: {} });
      setCurrentDbClient(db, 'mixed-replay');
      try { await retryPendingPiUsageReceipts(); } finally { clearCurrentDbClient(db); }
    }
    expect(writes).toHaveBeenLastCalledWith('usage.recordPiUsage', expect.arrayContaining([
      expect.objectContaining({ receiptId: 'pi:subscription', amount: 0.001041, actualCost: false }),
    ]));
    await h.dispose();
  });

  it.each(['codex', 'pi'] as const)(
    'retains %s token facts when pricing rejects',
    async (source) => {
      const h = harness();
      pricing(false);
      effects.fn('getGatewayModelPricingForModel').mockRejectedValue(new Error('offline'));
      h.emit(event('done', { usage: usage(source) }, { source }));
      await microtasks();
      expect(effects.fn('recordTurnSpend')).not.toHaveBeenCalled();
      expect(effects.fn('recordTurnUsageOnMessage')).toHaveBeenCalledWith(
        expect.objectContaining({
          clientId: 'assistant-row',
          turnUsageDetails: expect.objectContaining({ inputTokens: 100, outputTokens: 20 }),
        }),
      );
      expect(effects.fn('recordModelTurnUsage')).toHaveBeenCalledWith(
        expect.objectContaining({ inputTokensDelta: 100, outputTokensDelta: 20 }),
      );
      await h.dispose();
    },
  );

  it('keeps accepted old-turn accounting after replacement and does not block delivery on model lookup', async () => {
    const h = harness(),
      replacement = harness(),
      model = deferred<string>();
    pricing(false);
    const lifecycle = createSessionBindingLifecycle<Session, null>({
      log: h.deps.log,
      restoreInteractionListener: vi.fn(),
      beforeReplace: vi.fn(),
      onBind: vi.fn(),
      broadcastStatus: vi.fn(),
      captureCloseContext: () => null,
      cleanupClosedSession: vi.fn(),
      beforeCloseTeardown: vi.fn(),
      finalizeClosedSession: vi.fn(),
    });
    const registration = lifecycle.beginBinding(h.session)!;
    registration.disposers.push(h.session.onEvent(h.emit));
    lifecycle.attachStatusListener(registration);
    h.deps.turnModelPromiseBySession.set('task', model.promise);
    h.emit(event('done', { usage: usage('codex') }));
    expect(effects.fn('broadcast')).toHaveBeenCalledOnce();
    expect(effects.fn('recordSchedulerTurnCost')).not.toHaveBeenCalled();
    lifecycle.beginBinding(replacement.session);
    effects.fn('consumeLastAssistantPersistId').mockReturnValue('new-row');
    model.resolve('test-model');
    await microtasks();
    expect(effects.fn('recordSchedulerTurnCost')).toHaveBeenCalledWith(
      expect.objectContaining({ clientId: 'assistant-row' }),
    );
    expect(lifecycle.getSession('task')).toBe(replacement.session);
    await h.dispose();
    await replacement.dispose();
  });

  it('uses only the Claude cumulative delta after establishing a baseline', async () => {
    const h = harness();
    effects.fn('getSessionProvider').mockReturnValue('custom-api');
    effects
      .fn('getActiveCatalog')
      .mockReturnValue({ providers: [{ id: 'custom-api', auth: { method: 'api_key' }, access: { kind: 'api' } }] });
    effects.fn('getGatewayAccountCurrency').mockResolvedValue('USD');
    effects.fn('consumeLastAssistantPersistId').mockReturnValue('assistant-row');
    h.emit(
      event(
        'done',
        { total_cost_usd: 100, usage: { input_tokens: 5000 } },
        { source: 'claude-code' },
      ),
    );
    await microtasks();
    expect(effects.fn('recordTurnSpend')).not.toHaveBeenCalled();
    h.emit(
      event(
        'done',
        { total_cost_usd: 102, usage: { input_tokens: 6000 } },
        { source: 'claude-code' },
      ),
    );
    await microtasks();
    expect(effects.fn('recordTurnSpend')).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 2, kind: 'actual-cost' }),
    );
    expect(effects.fn('recordSchedulerTurnCost')).toHaveBeenCalledWith(
      expect.objectContaining({ money: expect.objectContaining({ amount: 2 }) }),
    );
    await h.dispose();
  });

  it.each(['subscription', 'unpriced', 'api'] as const)(
    'records MiMo Claude Code usage using its billing route (%s)', async (mode) => {
      const h = harness();
      pricing(true);
      effects.fn('getSessionProvider').mockReturnValue('mimo-account');
      effects.fn('getActiveCatalog').mockReturnValue({ providers: [{
        id: 'mimo-account', auth: { method: 'apiKey' },
        access: { kind: mode === 'api' ? 'api' : 'subscription' },
      }] });
      if (mode === 'unpriced') {
        effects.fn('getCodexProviderSubscriptionValuePrice').mockReturnValue(undefined);
        effects.fn('getSubscriptionDirectValuePrice').mockReturnValue(undefined);
        effects.fn('getModelPriceQuote').mockReturnValue(undefined);
      }
      h.emit(event('done', {
        total_cost_usd: 2,
        modelUsageCumulativeStartsAtZero: true,
        modelUsage: { 'mimo-v2-pro': { inputTokens: 100, outputTokens: 20, costUSD: 2 } },
        usageSegmentsComplete: true,
        usageSegments: [{ ...segment, model: 'mimo-v2-pro', cacheReadTokens: 0 }],
      }, { source: 'claude-code' }));
      await microtasks();
      expect(effects.fn('recordModelTurnUsage')).toHaveBeenCalledWith(expect.objectContaining({
        model: mode === 'api' ? 'mimo-v2-pro' : 'mimo-v2-pro#billing=subscription',
        inputTokensDelta: 100, outputTokensDelta: 20,
        money: expect.objectContaining({ kind: mode === 'api' ? 'actual-cost' : 'value-estimate' }),
      }));
      expect(effects.fn('recordTurnSpend')).toHaveBeenCalledTimes(mode === 'api' ? 1 : 0);
      expect(effects.fn('recordSessionTurnSpend')).toHaveBeenCalledTimes(mode === 'api' ? 1 : 0);
      if (mode === 'subscription') {
        expect(effects.fn('recordSchedulerTurnCost')).toHaveBeenCalledWith(expect.objectContaining({
          money: expect.objectContaining({ kind: 'value-estimate', amount: expect.any(Number) }),
        }));
      }
      await h.dispose();
    },
  );

  it.each([[false, false], [true, false], [false, true], [true, true]])('keeps independent Claude subscription accounting out of actual spend (fallback=%s, deleted=%s)', async (fallback, deleted) => {
    const h = harness();
    pricing(true);
    effects.fn('getSessionProvider').mockReturnValue('claude-account');
    effects.fn('getActiveCatalog').mockReturnValue({ providers: [{ id: 'claude-account', auth: { method: 'oauth', native: 'claude' }, access: { kind: 'subscription' } }] });
    h.deps.lastReportedCostUsdBySession.set('task', 10);
    if (deleted) {
      h.emit(event('status', { isRunning: true }, { source: 'claude-code' }));
      effects.fn('getActiveCatalog').mockReturnValue({ providers: [] });
      effects.fn('getSessionProvider').mockReturnValue('new-api-account');
    }
    h.emit(event('done', {
      total_cost_usd: 12,
      usage: { input_tokens: 100, output_tokens: 20 },
      ...(fallback ? {} : {
        modelUsageCumulativeStartsAtZero: true,
        modelUsage: { 'claude-sonnet-4-6': { inputTokens: 100, outputTokens: 20, costUSD: 2 } },
      }),
    }, { source: 'claude-code' }));
    await microtasks();
    expect(effects.fn('recordTurnSpend')).not.toHaveBeenCalled();
    expect(effects.fn('recordSessionTurnSpend')).not.toHaveBeenCalled();
    if (!fallback) expect(effects.fn('getCodexProviderSubscriptionValuePrice')).toHaveBeenCalledWith('claude-account', 'claude-sonnet-4-6', expect.anything(), undefined, undefined, 'claude-code');
    if (!fallback) expect(effects.fn('recordModelTurnUsage')).toHaveBeenCalledWith(expect.objectContaining({
      model: expect.stringContaining('#billing=subscription'),
      inputTokensDelta: 100, outputTokensDelta: 20,
      money: expect.objectContaining({ kind: 'value-estimate' }),
    }));
    await h.dispose();
  });

  it.each(['provider', 'fallback'] as const)(
    'uses the retained pricing model for Auto Claude subscription quotes (%s lookup)',
    async (lookupMode) => {
      const h = harness();
      pricing(true);
      h.deps.readSessionModelForUsage.mockResolvedValue('auto');
      effects.fn('getSessionProvider').mockReturnValue('claude-account');
      effects.fn('getActiveCatalog').mockReturnValue({
        providers: [{
          id: 'claude-account',
          auth: { method: 'oauth', native: 'claude' },
          access: { kind: 'subscription' },
        }],
      });
      const opusQuote = {
        providerId: 'anthropic',
        modelId: 'claude-opus-5-5',
        currency: 'USD' as const,
        source: 'subscription-reference' as const,
        approximate: true,
        inputPerMtok: 4,
        outputPerMtok: 20,
      };
      effects.fn('getSubscriptionDirectValuePrice').mockReturnValue(undefined);
      effects.fn('getCodexProviderSubscriptionValuePrice').mockImplementation((_provider: unknown, model: unknown) => (
        lookupMode === 'provider' && model === 'claude-opus-5-5' ? opusQuote : undefined
      ));
      effects.fn('getClaudeSubscriptionValuePrice').mockImplementation((model: unknown) => (
        lookupMode === 'fallback' && model === 'claude-opus-5-5' ? opusQuote : undefined
      ));
      const capacityTurn = vi.fn(() => true);
      bindTurnUsagePorts({ recordSubscriptionCapacityTurn: capacityTurn });
      try {
        h.emit(event('status', { isRunning: true }, { source: 'claude-code' }));
        h.emit(event('done', {
          total_cost_usd: 0,
          modelUsageCumulativeStartsAtZero: true,
          modelUsage: { auto: { inputTokens: 100_000, outputTokens: 0, costUSD: 0 } },
          usageSegmentsComplete: true,
          usageSegments: [{
            id: 'claude:1:__main__',
            model: 'claude-opus-5-5',
            inputTokens: 100_000,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheCreateTokens: 0,
            complete: true,
          }],
        }, { source: 'claude-code' }));
        await microtasks();
        expect(effects.fn('getCodexProviderSubscriptionValuePrice')).toHaveBeenCalledWith(
          'claude-account',
          'claude-opus-5-5',
          expect.anything(),
          undefined,
          undefined,
          'claude-code',
        );
        if (lookupMode === 'fallback') {
          expect(effects.fn('getClaudeSubscriptionValuePrice')).toHaveBeenCalledWith(
            'claude-opus-5-5',
            expect.anything(),
            undefined,
            undefined,
          );
        }
        expect(effects.fn('recordModelTurnUsage')).toHaveBeenCalledWith(expect.objectContaining({
          model: 'auto#billing=subscription',
          inputTokensDelta: 100_000,
          money: expect.objectContaining({ kind: 'value-estimate', amount: 0.4, currency: 'USD' }),
        }));
        expect(effects.fn('recordSchedulerTurnCost')).toHaveBeenCalledWith(expect.objectContaining({
          money: expect.objectContaining({ kind: 'value-estimate', amount: 0.4, currency: 'USD' }),
          turnUsageDetails: expect.objectContaining({
            model: 'auto',
            perModelCost: [expect.objectContaining({
              model: 'claude-opus-5-5',
              money: expect.objectContaining({ kind: 'value-estimate', amount: 0.4 }),
            })],
          }),
        }));
        expect(capacityTurn).toHaveBeenCalledWith(expect.objectContaining({
          model: 'claude-opus-5-5',
          money: expect.objectContaining({ kind: 'value-estimate', amount: 0.4 }),
        }));
      } finally {
        bindTurnUsagePorts({ recordSubscriptionCapacityTurn: () => false });
        await h.dispose();
      }
    },
  );

  it.each([
    'unpriced-main',
    'unpriced-main-backend-model',
    'unpriced-fallback',
    'priced-main',
    'priced-main-backend-model',
  ] as const)(
    'routes opaqueMagpie Claude Code turns safely (%s)',
    async (scenario) => {
      const h = harness();
      effects.fn('getSessionProvider').mockReturnValue('custom-magpie');
      effects.fn('getGatewayAccountCurrency').mockResolvedValue('USD');
      effects.fn('consumeLastAssistantPersistId').mockReturnValue('assistant-row');
      h.deps.readSessionModelForUsage = vi.fn(async () => 'magpie-mix');
      effects.fn('getActiveCatalog').mockReturnValue({
        providers: [
          {
            id: 'custom-magpie',
            auth: { method: 'api_key' },
            access: { kind: 'api' },
            models: {
              'claude-code': [
                {
                  id: 'magpie-mix',
                  name: 'Magpie Mix',
                  opaqueModelId: true,
                },
              ],
            },
          },
        ],
      });
      const isPriced = scenario === 'priced-main' || scenario === 'priced-main-backend-model';
      const reportedModel =
        scenario === 'unpriced-main-backend-model' || scenario === 'priced-main-backend-model'
          ? 'claude-sonnet-4-6'
          : 'magpie-mix';
      effects.fn('getReferenceModelPricing').mockReturnValue(
        isPriced
          ? {
              'custom-magpie': {
                'magpie-mix\u0000claude-code': {
                  providerId: 'custom-magpie',
                  modelId: 'magpie-mix',
                  currency: 'USD',
                  source: 'provider-reference',
                  approximate: true,
                  inputPerMtok: 2,
                  outputPerMtok: 10,
                },
              },
            }
          : {},
      );

      h.emit(event('status', { isRunning: true }, { source: 'claude-code' }));
      if (scenario === 'unpriced-fallback') {
        h.deps.lastReportedCostUsdBySession.set('task', 10);
        h.emit(event('done', {
          total_cost_usd: 12,
          duration_ms: 500,
          usage: { input_tokens: 100, output_tokens: 20 },
        }, { source: 'claude-code' }));
      } else {
        h.emit(event('done', {
          total_cost_usd: 9.99,
          modelUsageCumulativeStartsAtZero: true,
          modelUsage: {
            [reportedModel]: { inputTokens: 1_000_000, outputTokens: 0, costUSD: 9.99 },
          },
          usageSegmentsComplete: true,
          usageSegments: [{
            id: 'req-1',
            model: reportedModel,
            inputTokens: 1_000_000,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheCreateTokens: 0,
            complete: true,
          }],
        }, { source: 'claude-code' }));
      }
      await microtasks();

      expect(effects.fn('recordTurnSpend')).not.toHaveBeenCalled();
      expect(effects.fn('recordSessionTurnSpend')).not.toHaveBeenCalled();
      if (isPriced) {
        expect(effects.fn('recordModelTurnUsage')).toHaveBeenCalledWith(expect.objectContaining({
          model: reportedModel,
          inputTokensDelta: 1_000_000,
          money: null,
        }));
        expect(effects.fn('recordSchedulerTurnCost')).toHaveBeenCalledWith(expect.objectContaining({
          clientId: 'assistant-row',
          money: expect.objectContaining({ amount: 2, kind: 'value-estimate' }),
          turnUsageDetails: expect.objectContaining({ model: reportedModel, inputTokens: 1_000_000 }),
        }));
      } else if (scenario === 'unpriced-fallback') {
        expect(effects.fn('recordSchedulerTurnCost')).not.toHaveBeenCalled();
        expect(effects.fn('recordTurnUsageOnMessage')).toHaveBeenCalledWith(expect.objectContaining({
          clientId: 'assistant-row',
          turnUsageDetails: expect.objectContaining({ model: 'magpie-mix' }),
        }));
      } else {
        expect(effects.fn('recordSchedulerTurnCost')).not.toHaveBeenCalled();
        expect(effects.fn('recordModelTurnUsage')).toHaveBeenCalledWith(expect.objectContaining({
          model: reportedModel,
          inputTokensDelta: 1_000_000,
          money: null,
        }));
        expect(effects.fn('recordTurnUsageOnMessage')).toHaveBeenCalledWith(expect.objectContaining({
          clientId: 'assistant-row',
          turnUsageDetails: expect.objectContaining({ model: reportedModel, inputTokens: 1_000_000 }),
        }));
      }
      await h.dispose();
    },
  );

  it.each(['legacy-unpriced-backend-model', 'receipt-priced-backend-model'] as const)(
    'routes opaqueMagpie Pi turns safely (%s)',
    async (scenario) => {
      const h = harness();
      effects.fn('getSessionProvider').mockReturnValue('custom-magpie');
      effects.fn('isUserProviderSession').mockReturnValue(true);
      effects.fn('currentLedgerCurrency').mockReturnValue('USD');
      effects.fn('isLedgerCurrencyKnown').mockReturnValue(true);
      effects.fn('consumeLastAssistantPersistId').mockReturnValue('assistant-row');
      Object.defineProperty(h.session, 'model', { value: 'magpie-mix' });
      h.deps.readSessionModelForUsage = vi.fn(async () => 'magpie-mix');
      effects.fn('piUsageToTokens').mockReturnValue({
        inputTokens: 1_000_000,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreateTokens: 0,
      });
      effects.fn('getActiveCatalog').mockReturnValue({
        providers: [
          {
            id: 'custom-magpie',
            auth: { method: 'api_key' },
            access: { kind: scenario === 'receipt-priced-backend-model' ? 'managed' : 'api' },
            models: {
              pi: [{ id: 'magpie-mix', name: 'Magpie Mix', opaqueModelId: true }],
            },
          },
        ],
      });
      effects.fn('getReferenceModelPricing').mockReturnValue(
        scenario === 'receipt-priced-backend-model'
          ? {
              'custom-magpie': {
                'magpie-mix\u0000pi': {
                  providerId: 'custom-magpie',
                  modelId: 'magpie-mix',
                  currency: 'USD',
                  source: 'provider-reference',
                  approximate: true,
                  inputPerMtok: 2,
                  outputPerMtok: 10,
                },
              },
            }
          : {
              'custom-magpie': {
                'claude-sonnet-4-6\u0000pi': {
                  providerId: 'custom-magpie',
                  modelId: 'claude-sonnet-4-6',
                  currency: 'USD',
                  source: 'provider-reference',
                  approximate: true,
                  inputPerMtok: 3,
                  outputPerMtok: 15,
                },
              },
            },
      );

      h.emit(event('status', { isRunning: true }, { source: 'pi' }));
      if (scenario === 'receipt-priced-backend-model') {
        const writes = vi.fn(async (_name: string, _rows: PiUsageWrite[]) => ({ changed: true }));
        effects.fn('getDbClient').mockReturnValue({ tx: writes, queryOne: async () => null });
        h.emit(event('account_usage', {
          type: 'pi/request_usage',
          usage: {
            settlementId: 'opaque-pi-turn',
            receipts: [{
              id: 'pi:1',
              model: 'claude-sonnet-4-6',
              inputTokens: 1_000_000,
              outputTokens: 0,
              cacheReadTokens: 0,
              cacheCreateTokens: 0,
              recordedAt: Date.now(),
            }],
          },
        }, { source: 'pi' }));
        await flushSessionPiTurnUsage();
        expect(writes).toHaveBeenCalledTimes(2);
        expect(writes).toHaveBeenLastCalledWith('usage.recordPiUsage', [
          expect.objectContaining({ model: 'claude-sonnet-4-6', amount: 0, actualCost: false }),
        ]);
        expect(effects.fn('broadcastSessionSpend')).not.toHaveBeenCalled();
      } else {
        h.emit(event('done', {
          usage: {
            inputTokens: 1_000_000,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
            segmentsComplete: true,
            segments: [{
              id: 'pi:1',
              model: 'claude-sonnet-4-6',
              inputTokens: 1_000_000,
              outputTokens: 0,
              cacheReadTokens: 0,
              cacheCreateTokens: 0,
              costUsd: 9.99,
            }],
          },
        }, { source: 'pi' }));
        await flushSessionPiTurnUsage();
        expect(effects.fn('recordTurnSpend')).not.toHaveBeenCalled();
        expect(effects.fn('recordSchedulerTurnCost')).not.toHaveBeenCalled();
        expect(effects.fn('recordModelTurnUsage')).toHaveBeenCalledWith(expect.objectContaining({
          model: 'claude-sonnet-4-6',
          inputTokensDelta: 1_000_000,
          money: null,
        }));
      }
      await h.dispose();
    },
  );

  it.each([
    { scenario: 'official-custom-id-reference', providerId: 'anthropic-work', upstream: 'https://api.anthropic.com', source: 'provider-reference' as const, expectKind: 'actual-cost' as const, expectAmount: 2.75 },
    { scenario: 'official-custom-id-override', providerId: 'anthropic-work', upstream: 'https://api.anthropic.com', source: 'user-override' as const, expectKind: 'value-estimate' as const, expectAmount: 3 },
    { scenario: 'relay-with-anthropic-preset', providerId: 'anthropic-api', upstream: 'https://relay.example', source: 'provider-reference' as const, expectKind: 'value-estimate' as const, expectAmount: 3 },
  ])('classifies official vs relayed Anthropic API connections by endpoint ($scenario)', async ({
    providerId,
    upstream,
    source,
    expectKind,
    expectAmount,
  }) => {
    const h = harness();
    effects.fn('getSessionProvider').mockReturnValue(providerId);
    effects.fn('getGatewayAccountCurrency').mockResolvedValue('USD');
    effects.fn('consumeLastAssistantPersistId').mockReturnValue('assistant-row');
    h.deps.readSessionModelForUsage = vi.fn(async () => 'claude-sonnet-4-6');
    effects.fn('getActiveCatalog').mockReturnValue({
      providers: [
        {
          id: providerId,
          auth: { method: 'api_key' },
          access: { kind: 'api' },
          routing: { 'claude-code': { upstream } },
          models: { 'claude-code': [{ id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', catalogPresetId: 'anthropic-api' }] },
        },
      ],
    });
    effects.fn('getReferenceModelPricing').mockReturnValue({
      [providerId]: {
        'claude-sonnet-4-6\u0000claude-code': {
          providerId,
          modelId: 'claude-sonnet-4-6',
          currency: 'USD',
          source,
          approximate: true,
          inputPerMtok: 3,
          outputPerMtok: 15,
        },
      },
    });
    h.emit(event('status', { isRunning: true }, { source: 'claude-code' }));
    h.emit(event('done', {
      total_cost_usd: 2.75,
      modelUsageCumulativeStartsAtZero: true,
      modelUsage: {
        'claude-sonnet-4-6': { inputTokens: 1_000_000, outputTokens: 0, costUSD: 2.75 },
      },
      usageSegmentsComplete: true,
      usageSegments: [{
        id: 'claude:1:__main__',
        model: 'claude-sonnet-4-6',
        inputTokens: 1_000_000,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreateTokens: 0,
        complete: true,
      }],
    }, { source: 'claude-code' }));
    await microtasks();

    expect(effects.fn('recordSchedulerTurnCost')).toHaveBeenCalledWith(expect.objectContaining({
      clientId: 'assistant-row',
      money: expect.objectContaining({ amount: expectAmount, kind: expectKind }),
    }));
    if (expectKind === 'actual-cost') {
      expect(effects.fn('recordTurnSpend')).toHaveBeenCalledWith(expect.objectContaining({ amount: expectAmount }));
    } else {
      expect(effects.fn('recordTurnSpend')).not.toHaveBeenCalled();
    }
    await h.dispose();
  });

  it('prices opaque main and distinct subagent models separately in one Claude turn', async () => {
    const h = harness();
    effects.fn('getSessionProvider').mockReturnValue('custom-magpie');
    effects.fn('getGatewayAccountCurrency').mockResolvedValue('USD');
    effects.fn('consumeLastAssistantPersistId').mockReturnValue('assistant-row');
    h.deps.readSessionModelForUsage = vi.fn(async () => 'magpie-mix');
    effects.fn('getActiveCatalog').mockReturnValue({
      providers: [
        {
          id: 'custom-magpie',
          auth: { method: 'api_key' },
          access: { kind: 'api' },
          routing: { 'claude-code': { upstream: 'https://magpie.example' } },
          models: {
            'claude-code': [
              { id: 'magpie-mix', name: 'Magpie Mix', opaqueModelId: true },
              { id: 'claude-haiku-4-5', name: 'Haiku' },
            ],
          },
        },
      ],
    });
    effects.fn('getReferenceModelPricing').mockReturnValue({
      'custom-magpie': {
        'magpie-mix\u0000claude-code': {
          providerId: 'custom-magpie',
          modelId: 'magpie-mix',
          currency: 'USD',
          source: 'provider-reference',
          approximate: true,
          inputPerMtok: 2,
          outputPerMtok: 10,
        },
        'claude-haiku-4-5\u0000claude-code': {
          providerId: 'custom-magpie',
          modelId: 'claude-haiku-4-5',
          currency: 'USD',
          source: 'provider-reference',
          approximate: true,
          inputPerMtok: 1,
          outputPerMtok: 5,
        },
      },
    });
    h.emit(event('status', { isRunning: true }, { source: 'claude-code' }));
    h.emit(event('done', {
      total_cost_usd: 10.5,
      modelUsageCumulativeStartsAtZero: true,
      modelUsage: {
        'claude-sonnet-4-6': { inputTokens: 1_000_000, outputTokens: 0, costUSD: 9.99 },
        'claude-haiku-4-5': { inputTokens: 500_000, outputTokens: 0, costUSD: 0.51 },
      },
      usageSegmentsComplete: true,
      usageSegments: [
        {
          id: 'claude:1:__main__',
          model: 'claude-sonnet-4-6',
          inputTokens: 1_000_000,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          complete: true,
        },
        {
          id: 'claude:2:toolu_1',
          model: 'claude-haiku-4-5',
          inputTokens: 500_000,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          complete: true,
        },
      ],
    }, { source: 'claude-code' }));
    await microtasks();

    expect(effects.fn('recordTurnSpend')).not.toHaveBeenCalled();
    expect(effects.fn('recordSchedulerTurnCost')).toHaveBeenCalledWith(expect.objectContaining({
      clientId: 'assistant-row',
      money: expect.objectContaining({ amount: 2.5, kind: 'value-estimate' }),
    }));
    await h.dispose();
  });
});


describe('Bot adapters in the shared event pipeline', () => {
  it('keeps peer replies private in persistence and broadcast before done clears the input', () => {
    const h = harness();
    h.deps.agentInputCoordinatorHolder.getActiveInputClientId.mockReturnValue('bot-dm:thread:delivery');
    h.deps.agentInputCoordinatorHolder.onTurnEvent.mockImplementation(() => {
      h.deps.agentInputCoordinatorHolder.getActiveInputClientId.mockReturnValue(null);
    });
    h.emit(event('text', { text: 'private reply' }));
    expect(h.deps.broadcastToAllWindows).toHaveBeenLastCalledWith('maker:event', expect.objectContaining({
      event: expect.objectContaining({ agentMeta: expect.objectContaining({
        botPrivateReply: true, replyToClientId: 'bot-dm:thread:delivery' }) }),
    }));
    h.emit(event('done'));
    expect(h.deps.broadcastToAllWindows).toHaveBeenCalledWith('maker:event', expect.objectContaining({
      event: expect.objectContaining({ type: 'done', agentMeta: expect.objectContaining({ botPrivateReply: true }) }),
    }));
  });

  it.each([
    ['bot-dm:thread:delivery', null, true],
    ['retry-input', { clientId: 'retry-input', autoResume: true, retrySourceClientId: 'bot-dm:thread:delivery' }, true],
    ['human-steer', { clientId: 'human-steer', autoResume: false }, false],
    ['task-result:normal', null, false],
  ] as const)('keeps B2B replies quiet without hiding owner or task replies (%s)', async (inputId, provenance, privateReply) => {
    const h = harness();
    h.deps.agentInputCoordinatorHolder.getActiveInputClientId.mockReturnValue(inputId);
    h.deps.agentInputCoordinatorHolder.getAcceptedInputProvenance.mockReturnValue(provenance);
    h.emit(event('text', { text: 'Result' }));
    expect(h.deps.broadcastToAllWindows).toHaveBeenCalledWith('maker:event', expect.objectContaining({
      event: expect.objectContaining({ agentMeta: expect.objectContaining({ botPrivateReply: privateReply }) }),
    }));
    await h.dispose();
  });

  it('keeps a B2B execution error visible', async () => {
    const h = harness();
    h.deps.agentInputCoordinatorHolder.getActiveInputClientId.mockReturnValue('bot-dm:thread:delivery');
    h.emit(event('error', { message: 'Execution failed', isTerminal: true }));
    expect(h.deps.broadcastToAllWindows).toHaveBeenCalledWith('maker:event', expect.objectContaining({
      event: expect.objectContaining({ type: 'error', agentMeta: expect.objectContaining({ botPrivateReply: false }) }),
    }));
    await h.dispose();
  });

  it('attributes ACP deltas without listing turn inputs or plugin engines before completion', async () => {
    const h = harness(undefined, 'acp');
    const input = h.deps.agentInputCoordinatorHolder;
    input.getActiveInputClientId.mockReturnValue('human-steer');
    input.getActiveInputClientIds.mockReturnValue(['plugin-target:original', 'human-steer']);
    const providerId = 'acp-plugin:demo:engine';
    effects.fn('getSessionProvider').mockReturnValue(providerId);
    const list = vi.spyOn(getPluginHarnessRegistry(), 'list').mockReturnValue([{
      key: 'demo:engine', ghostId: 'demo', harnessId: 'engine', name: 'Demo',
      protocol: 'acp', availability: { state: 'available' }, models: [],
    }]);
    const turn = { sessionInstanceId: h.session.instanceId, sessionTurnGeneration: 3 };
    try {
      h.emit({ ...turn, type: 'thinking', data: { stage: 'delta', blockId: 'thought', text: 'A' } });
      h.emit({ ...turn, type: 'text', data: { text: 'B', isFinal: false } });
      expect(input.getActiveInputClientIds).not.toHaveBeenCalled();
      expect(list).not.toHaveBeenCalled();
      expect(h.deps.broadcastToAllWindows).toHaveBeenLastCalledWith('maker:event', expect.objectContaining({
        event: expect.objectContaining({ type: 'text', agentMeta: expect.objectContaining({ replyToClientId: 'human-steer' }) }),
      }));
      h.emit({ ...turn, type: 'done', data: {
        type: 'acp/prompt_end', status: 'completed', result: 'B', usageModel: 'demo',
        usage: { inputTokens: 12, outputTokens: 2, cacheReadTokens: 0, cacheCreationTokens: 0 },
      } });
      expect(input.getActiveInputClientIds).toHaveBeenCalledExactlyOnceWith('task', 3);
      expect(effects.fn('recordModelTurnUsage')).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        providerId, engineName: 'Demo', inputTokensDelta: 12, outputTokensDelta: 2,
      }));
      expect(h.deps.onPluginTaskTerminal).toHaveBeenCalledExactlyOnceWith('task', {
        instanceId: h.session.instanceId, generation: 3,
      }, 'completed', undefined, ['plugin-target:original']);
    } finally {
      list.mockRestore();
      await h.dispose();
    }
  });

  it.each([false, true])('attributes plugin terminal to the original accepted input (retry=%s)', async retry => {
    const h = harness();
    h.deps.agentInputCoordinatorHolder.getActiveInputClientId.mockReturnValue(retry ? 'retry-receipt' : 'plugin-target:original');
    h.deps.agentInputCoordinatorHolder.getActiveInputClientIds.mockReturnValue(['plugin-target:original', 'human-steer']);
    if (retry) h.deps.agentInputCoordinatorHolder.getAcceptedInputProvenance.mockReturnValue({
      clientId: 'retry-receipt', autoResume: true, retrySourceClientId: 'plugin-target:original',
    });
    h.deps.agentInputCoordinatorHolder.onTurnEvent.mockImplementation(() => {
      h.deps.agentInputCoordinatorHolder.getActiveInputClientId.mockReturnValue('plugin-target:next');
      h.deps.agentInputCoordinatorHolder.getActiveInputClientIds.mockReturnValue(['plugin-target:next']);
    });
    h.emit(event('done', { status:'completed' }, {sessionInstanceId:h.session.instanceId,sessionTurnGeneration:0}));
    await microtasks();
    expect(h.deps.onPluginTaskTerminal).toHaveBeenCalledExactlyOnceWith('task', {
      instanceId:h.session.instanceId,generation:0,
    }, 'completed', undefined, ['plugin-target:original']);
    await h.dispose();
  });

  it('attributes group-lane turns as private and hands the terminal to the group chat', async () => {
    const h = harness();
    const settleLaneTurn = vi.fn(async () => true);
    (h.deps as unknown as { botGroupChatServiceHolder: unknown }).botGroupChatServiceHolder = { settleLaneTurn };
    h.deps.agentInputCoordinatorHolder.getActiveInputClientId.mockReturnValue('bot-group:g1:turn:bot-a');
    h.emit(event('text', { text: '我来补充' }));
    expect(h.deps.broadcastToAllWindows).toHaveBeenLastCalledWith('maker:event', expect.objectContaining({
      event: expect.objectContaining({ agentMeta: expect.objectContaining({ botPrivateReply: true, botGroupLane: true }) }),
    }));
    const ids = ['bot-group:g1:turn:bot-a', 'human'];
    h.deps.agentInputCoordinatorHolder.getActiveInputClientIds.mockReturnValue(ids);
    h.deps.agentInputCoordinatorHolder.getActiveInputClientId.mockReturnValue('human');
    h.emit(event('done', { result: '我来补充' }, { sessionTurnGeneration: 7 }));
    await microtasks();
    expect(h.deps.agentInputCoordinatorHolder.getActiveInputClientIds).toHaveBeenCalledExactlyOnceWith('task', 7);
    expect(settleLaneTurn).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'task', activeInputClientId: 'human', activeInputClientIds: ids, outcome: 'done', resultText: '我来补充',
    }));
    await h.dispose();
  });

  describe('group settlement of interrupted turns', () => {
    const draft = 'Draft the user never approved';
    const codexInterrupted = event('done', { cancelled: true, raw: { id: 'turn-1', status: 'interrupted' } });
    const codexCompleted = event('done', { raw: { id: 'turn-1', status: 'completed' } });

    function groupHarness(inputs = ['first-input'], ...session: Parameters<typeof harness>) {
      const h = harness(...session);
      const receipts: Array<{ input: string; action: string; text?: string }> = [];
      const running = new Map(inputs.map(clientId => [clientId, {
        execution: { id: clientId, epoch: 1, conversation_id: 'room', bot_id: 'bot', access_mode: 'chat' },
        sessionId: 'task', clientId, started: 0,
        lifecycle: createChatExecutionLifecycle<BotGroupLaneTerminal>({ id: clientId, epoch: 1 }),
      }]));
      type Settlement = Parameters<typeof createChatExecutionSettlement>;
      const settlement = createChatExecutionSettlement({
        changed: vi.fn(), current: () => true, localBot: () => undefined, translate: (key: string) => key,
        media: { upload: async () => [] }, runtime: { log: h.deps.log },
        prepareReplyFiles: async (text: string) => ({ text, attachments: [] }),
        prepareReplyImages: async (text: string) => ({ text, attachments: [] }),
        storedReply: async (_sessionId: string, rowId: string) => rowId === 'assistant-row' ? draft : null,
      } as unknown as Settlement[0], {
        running, textProgress: new Map(), failureCodes: new Map(),
        updateExecution: async (run: { clientId: string }, action: string, extra?: { content?: Array<{ type: string; text?: string }> }) => {
          const text = extra?.content?.find(block => block.type === 'text')?.text;
          receipts.push({ input: run.clientId, action, ...(text === undefined ? {} : { text }) });
          return {};
        },
        forgetRun: (run: { clientId: string }) => { running.delete(run.clientId); },
      } as unknown as Settlement[1]);
      const terminals: BotGroupLaneTerminal[] = [];
      const groupService = {
        settleLaneTurn: async (terminal: BotGroupLaneTerminal) => {
          terminals.push(terminal);
          const ids = terminal.activeInputClientIds ?? [terminal.activeInputClientId];
          const runs = [...running.values()].filter(run => ids.includes(run.clientId));
          await Promise.all(runs.map(run =>
            settlement.settleExecution(run as unknown as Parameters<typeof settlement.settleExecution>[0], terminal)));
          return runs.length > 0;
        },
      };
      (h.deps as unknown as { botGroupChatServiceHolder: unknown }).botGroupChatServiceHolder = groupService;
      const finish = async (value: AgentEvent, options: { input?: string; row?: string } = {}) => {
        h.deps.agentInputCoordinatorHolder.getActiveInputClientId.mockReturnValue(options.input ?? 'first-input');
        h.deps.agentInputCoordinatorHolder.getActiveInputClientIds.mockReturnValue([options.input ?? 'first-input']);
        effects.fn('consumeLastAssistantPersistId').mockReturnValueOnce(options.row);
        h.emit(value);
      };
      return { h, receipts, finish, groupService, terminals };
    }

    it('publishes the stored reply when a completed turn carries no result', async () => {
      const { h, receipts, finish } = groupHarness();
      await finish(codexCompleted, { row: 'assistant-row' });
      await vi.waitFor(() => expect(receipts).toEqual([{ input: 'first-input', action: 'complete', text: draft }]));
      await h.dispose();
    });

    it.each([
      ['Codex', codexInterrupted],
      ['Claude Code', event('done', { subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_streaming' }, { source: 'claude-code' })],
      ['Claude Code tool', event('done', { subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_tools' }, { source: 'claude-code' })],
      ['Claude Code stop', event('done', { reason: 'user_stop_steered_query', replyInterrupted: true }, { source: 'claude-code' })],
      ['Pi', event('done', { status: 'cancelled' }, { source: 'pi' })],
    ])('cancels an interrupted %s turn without publishing its last message', async (_engine, interrupted) => {
      const { h, receipts, finish } = groupHarness();
      await finish(interrupted, { row: 'assistant-row' });
      await vi.waitFor(() => expect(receipts).toEqual([{ input: 'first-input', action: 'cancel' }]));
      await h.dispose();
    });

    it('still publishes a delivered reply when the task closes during later compaction', async () => {
      const { h, receipts, finish } = groupHarness();
      await finish(event('done', { status: 'cancelled', replyDelivered: true }, { source: 'pi' }), { row: 'assistant-row' });
      await vi.waitFor(() => expect(receipts).toEqual([{ input: 'first-input', action: 'complete', text: draft }]));
      await h.dispose();
    });

    it('cancels an interrupted turn that produced no message', async () => {
      const { h, receipts, finish } = groupHarness();
      await finish(codexInterrupted);
      await vi.waitFor(() => expect(receipts).toEqual([{ input: 'first-input', action: 'cancel' }]));
      await h.dispose();
    });

    it.each([
      ['completion', codexCompleted, codexInterrupted, { input: 'first-input', action: 'complete', text: draft }],
      ['interruption', codexInterrupted, codexCompleted, { input: 'first-input', action: 'cancel' }],
    ])('keeps only the first terminal when %s wins the race', async (_winner, first, second, receipt) => {
      const { h, receipts, finish } = groupHarness();
      await finish(first, { row: 'assistant-row' });
      await finish(second, { row: 'assistant-row' });
      await vi.waitFor(() => expect(receipts).toHaveLength(1));
      await microtasks();
      expect(receipts).toEqual([receipt]);
      await h.dispose();
    });

    describe('stopping from the task page', () => {
      const claudeAborted = event('done', { subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_streaming' }, { source: 'claude-code' });
      const claudeCompleted = event('done', { result: 'Second reply', subtype: 'success', terminal_reason: 'completed' }, { source: 'claude-code' });

      async function stoppableTurn(agentKind: 'claude-code' | 'codex', inputs = ['first-input'], holdReceipt = false) {
        const receipt = Promise.withResolvers<void>();
        if (!holdReceipt) receipt.resolve();
        const provider = createAsyncQueue<AgentEvent>();
        let running = false;
        let stopRejected = false;
        let onAbort: () => void | Promise<void> = () => {};
        let beforeDispatch = Promise.resolve();
        const { h, receipts, groupService, terminals } = groupHarness(inputs, {
          id: 'provider', agentKind, model: 'fixture',
          async send() { running = true; },
          async abort() { await onAbort(); },
          wasStopRejected: () => stopRejected,
          isTurnRunning: () => running, setInteractionResolver() {},
          events: () => provider, async close() { provider.end(); },
        } as unknown as AgentSessionHandle, agentKind);
        effects.fn('consumeLastAssistantPersistId').mockReturnValue('assistant-row');
        const coordinator: AgentInputCoordinator = new AgentInputCoordinator({
          closeSessionForRebuild: async () => {},
          sendToAgent: async (_id, message, _createOpts, opts) => {
            await h.session.send(typeof message === 'string' ? message : 'fixture', {
              onAccepted: async () => {
                opts.onVendorTurnReserved?.(h.session.getTurnGeneration());
                await opts.persistUserMessage?.onPersisted?.();
              },
            });
            await receipt.promise;
            return { kind: 'session-dispatch', source: agentKind, dispatched: true };
          },
          steerToAgent: vi.fn(), abortSession: () => confirmSessionStop(h.session, () => h.session.abort()), createUserMessage: vi.fn(), touchUserSend: vi.fn(async () => {}),
          emitProjection: vi.fn(), isTurnRunning: () => h.session.isTurnRunning(), hasPendingInteraction: () => false,
          getAgentKind: () => agentKind, getSdkSessionId: async () => { await beforeDispatch; return 'native'; },
          getTurnSessionIdentity: () => h.session, getTurnGeneration: () => h.session.getTurnGeneration(),
          reconcileTurnIdle: () => {
            if (h.session.isTurnRunning()) return false;
            h.session.reconcileStaleIdleTurnBoundary();
            return true;
          },
          onStoppedTurnRelease: sessionId => {
            void settleStoppedBotGroupTurn(groupService, sessionId, activeBotGroupInputId(coordinator, sessionId),
              coordinator.getActiveInputClientIds(sessionId));
          },
        });
        const deps = { ...h.dependencies, agentInputCoordinatorHolder: coordinator };
        const unwire = h.session.onEvent(value => handleSessionEvent(deps, h.session, value));
        const input = (clientId: string) => ({
          clientId, text: 'question', persistedContent: 'question', model: 'fixture', effort: '', workingDir: '/unused', permissionMode: 'auto' as const,
          createOpts: { agentKind, model: 'fixture', workingDir: '/unused' },
          chatMessage: { clientId, role: 'user' as const, content: 'question', createdAt: '2026-12-04T00:00:00Z' },
        });
        const enqueue = async (clientId: string, held = false) => {
          coordinator.enqueue(h.session.id, input(clientId));
          await vi.waitFor(() => expect(coordinator.getActiveInputClientId(h.session.id)).toBe(clientId));
          if (!held) await vi.waitFor(() => expect(h.session.isTurnRunning()).toBe(true));
          await microtasks();
        };
        await enqueue(inputs[0]);
        provider.push(event('text', { text: 'Half a reply' }, { source: agentKind }));
        await microtasks();
        return {
          receipts, terminals, enqueue,
          steer: (clientId: string) => coordinator.steer(h.session.id, input(clientId)),
          finish: async (value: AgentEvent) => { running = false; provider.push({ ...value }); await microtasks(); },
          enqueueHeld: async (clientId: string) => {
            let release = () => {};
            beforeDispatch = new Promise(resolve => { release = resolve; });
            await enqueue(clientId, true);
            return async () => { release(); await vi.waitFor(() => expect(h.session.isTurnRunning()).toBe(true)); await microtasks(); };
          },
          stop: async (abort: () => void | Promise<void> = () => {}) => {
            onAbort = abort;
            coordinator.stop(h.session.id, { keepQueue: true, pauseQueue: true });
            await microtasks();
            await vi.advanceTimersByTimeAsync(0);
          },
          goIdle: () => { running = false; },
          releaseReceipt: () => receipt.resolve(),
          reserveContinuation: () => coordinator.noteHostTurnContinuation(h.session.id, h.session.getTurnGeneration() + 1),
          rollBackContinuation: () => coordinator.noteHostTurnContinuationFailed(h.session.id, h.session.getTurnGeneration() + 1),
          rejectStop: () => { running = false; stopRejected = true; },
          activeInput: () => coordinator.getActiveInputClientId(h.session.id),
          pushLate: (value: AgentEvent) => { provider.push({ ...value }); },
          pushTerminal: (value: AgentEvent) => { running = false; provider.push({ ...value }); },
          dispose: async () => { unwire(); coordinator.onSessionClosed(h.session.id); await h.dispose(); },
        };
      }

      it('cancels at once when Claude Code goes idle before its aborted result arrives', async () => {
        const turn = await stoppableTurn('claude-code');
        await turn.stop(turn.goIdle);
        expect(turn.receipts).toEqual([{ input: 'first-input', action: 'cancel' }]);
        await turn.finish(claudeAborted);
        expect(turn.receipts).toEqual([{ input: 'first-input', action: 'cancel' }]);
        expect(turn.terminals).toHaveLength(1);
        await turn.dispose();
      });

      it('cancels every request of a steered turn when it is stopped', async () => {
        const turn = await stoppableTurn('claude-code', ['first-input', 'steered-input']);
        expect(await turn.steer('steered-input')).toBe(true);
        await turn.stop(turn.goIdle);
        await turn.finish(claudeAborted);
        expect(turn.receipts).toEqual([
          { input: 'first-input', action: 'cancel' },
          { input: 'steered-input', action: 'cancel' },
        ]);
        expect(turn.terminals).toHaveLength(1);
        await turn.dispose();
      });

      it('leaves the next turn alone when the stopped turn ends before it is dispatched', async () => {
        const turn = await stoppableTurn('claude-code', ['first-input', 'next-input']);
        await turn.stop(turn.goIdle);
        const dispatch = await turn.enqueueHeld('next-input');
        turn.pushLate(claudeAborted);
        await microtasks();
        expect(turn.terminals.map(terminal => terminal.activeInputClientId)).toEqual(['first-input']);
        expect(turn.activeInput()).toBe('next-input');
        await dispatch();
        await turn.finish(claudeCompleted);
        expect(turn.receipts).toEqual([
          { input: 'first-input', action: 'cancel' },
          { input: 'next-input', action: 'complete', text: 'Second reply' },
        ]);
        await turn.dispose();
      });

      it.each([
        ['earlier stop rejected first', 0, true],
        ['earlier stop rejected last', 0, false],
        ['later stop rejected first', 1, true],
        ['later stop rejected last', 1, false],
      ] as const)('cancels once when one of two overlapping stops succeeds (%s)', async (_order, rejected, rejectedFirst) => {
        const turn = await stoppableTurn('claude-code');
        const attempts = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
        await turn.stop(() => attempts[0].promise);
        await turn.stop(() => attempts[1].promise);
        turn.goIdle();
        const settle = async (index: number) => {
          if (index === rejected) attempts[index].reject(new Error('rejected'));
          else attempts[index].resolve();
          await microtasks();
          await vi.advanceTimersByTimeAsync(0);
        };
        await settle(rejectedFirst ? rejected : 1 - rejected);
        await settle(rejectedFirst ? 1 - rejected : rejected);
        await turn.finish(claudeAborted);
        expect(turn.receipts).toEqual([{ input: 'first-input', action: 'cancel' }]);
        await turn.dispose();
      });

      it('does not cancel when every overlapping stop is rejected', async () => {
        const turn = await stoppableTurn('claude-code');
        await turn.stop(() => Promise.reject(new Error('rejected')));
        await turn.stop(() => Promise.reject(new Error('rejected')));
        expect(turn.receipts).toEqual([]);
        await turn.dispose();
      });

      it('leaves the next turn alone when the stop overtook the dispatch receipt', async () => {
        const turn = await stoppableTurn('claude-code', ['first-input', 'next-input'], true);
        await turn.stop(turn.goIdle);
        expect(turn.receipts).toEqual([{ input: 'first-input', action: 'cancel' }]);
        turn.releaseReceipt();
        await microtasks();
        const dispatch = await turn.enqueueHeld('next-input');
        turn.pushLate(claudeAborted);
        await microtasks();
        expect(turn.terminals.map(terminal => terminal.activeInputClientId)).toEqual(['first-input']);
        await dispatch();
        await turn.finish(claudeCompleted);
        expect(turn.receipts.at(-1)).toEqual({ input: 'next-input', action: 'complete', text: 'Second reply' });
        await turn.dispose();
      });

      it('publishes the next reply when a stopped continuation never used its reserved turn', async () => {
        const turn = await stoppableTurn('claude-code', ['first-input', 'next-input']);
        turn.reserveContinuation();
        await turn.stop(turn.goIdle);
        turn.rollBackContinuation();
        await turn.enqueue('next-input');
        turn.pushLate(event('text', { text: 'Second reply' }, { source: 'claude-code' }));
        await turn.finish(claudeCompleted);
        expect(turn.receipts).toEqual([
          { input: 'first-input', action: 'cancel' },
          { input: 'next-input', action: 'complete', text: 'Second reply' },
        ]);
        await turn.dispose();
      });

      it.each(['claude-code', 'codex'] as const)('cancels once when the %s terminal arrives with the stop', async agentKind => {
        const turn = await stoppableTurn(agentKind);
        const terminal = agentKind === 'codex' ? codexInterrupted : claudeAborted;
        await turn.stop(() => turn.pushTerminal(terminal));
        expect(turn.receipts).toEqual([{ input: 'first-input', action: 'cancel' }]);
        await turn.dispose();
      });

      it('waits for the Codex terminal while its turn is still running', async () => {
        const turn = await stoppableTurn('codex');
        await turn.stop();
        expect(turn.receipts).toEqual([]);
        await turn.finish(codexInterrupted);
        expect(turn.receipts).toEqual([{ input: 'first-input', action: 'cancel' }]);
        await turn.dispose();
      });

      it('publishes a completed turn that was never stopped', async () => {
        const turn = await stoppableTurn('claude-code');
        await turn.finish(claudeCompleted);
        expect(turn.receipts).toEqual([{ input: 'first-input', action: 'complete', text: 'Second reply' }]);
        await turn.dispose();
      });

      it('keeps the next running turn intact when the stopped turn ends late', async () => {
        const turn = await stoppableTurn('claude-code', ['first-input', 'next-input']);
        await turn.stop(turn.goIdle);
        await turn.enqueue('next-input');
        turn.pushLate(claudeAborted);
        await microtasks();
        expect(turn.receipts).toEqual([{ input: 'first-input', action: 'cancel' }]);
        expect(turn.activeInput()).toBe('next-input');
        expect(turn.terminals.map(terminal => terminal.activeInputClientId)).toEqual(['first-input']);
        await turn.finish(claudeCompleted);
        expect(turn.receipts).toEqual([
          { input: 'first-input', action: 'cancel' },
          { input: 'next-input', action: 'complete', text: 'Second reply' },
        ]);
        await turn.dispose();
      });

      it.each(['before', 'during'] as const)('publishes a reply that completed %s the stop', async order => {
        const turn = await stoppableTurn('claude-code');
        if (order === 'before') turn.pushTerminal(claudeCompleted);
        await turn.stop(order === 'during' ? () => turn.pushTerminal(claudeCompleted) : undefined);
        await turn.finish(claudeAborted);
        expect(turn.receipts).toEqual([{ input: 'first-input', action: 'complete', text: 'Second reply' }]);
        await turn.dispose();
      });

      it.each(['claude-code', 'codex'] as const)('does not cancel a %s turn whose stop request failed', async agentKind => {
        const turn = await stoppableTurn(agentKind);
        await turn.stop(() => { if (agentKind === 'claude-code') turn.rejectStop(); });
        expect(turn.receipts).toEqual([]);
        if (agentKind === 'codex') {
          await turn.finish(codexCompleted);
          expect(turn.receipts).toEqual([{ input: 'first-input', action: 'complete', text: draft }]);
        }
        await turn.dispose();
      });

      it('publishes the next turn after the late result of the stopped one', async () => {
        const turn = await stoppableTurn('claude-code', ['first-input', 'next-input']);
        await turn.stop(turn.goIdle);
        await turn.finish(claudeAborted);
        await turn.enqueue('next-input');
        await turn.finish(claudeCompleted);
        expect(turn.receipts).toEqual([
          { input: 'first-input', action: 'cancel' },
          { input: 'next-input', action: 'complete', text: 'Second reply' },
        ]);
        await turn.dispose();
      });
    });

    it('still publishes the next message sent right after a stop', async () => {
      const { h, receipts, finish } = groupHarness(['first-input', 'next-input']);
      await finish(codexInterrupted, { row: 'assistant-row' });
      await finish(event('done', { result: 'Second reply', raw: { id: 'turn-2', status: 'completed' } }), { input: 'next-input' });
      await vi.waitFor(() => expect(receipts).toHaveLength(2));
      expect(receipts).toEqual(expect.arrayContaining([
        { input: 'first-input', action: 'cancel' },
        { input: 'next-input', action: 'complete', text: 'Second reply' },
      ]));
      await h.dispose();
    });
  });

  it('group steering snapshots the late acknowledgement before clearing the turn', async () => {
    const h = harness();
    const settleLaneTurn = vi.fn(async (_terminal: BotGroupLaneTerminal) => true);
    Object.assign(h.deps, { botGroupChatServiceHolder: { settleLaneTurn } });
    const input = h.deps.agentInputCoordinatorHolder;
    const ack = Promise.withResolvers<boolean>();
    input.getActiveInputClientId.mockReturnValue('group-cindy:b:1');
    input.getActiveInputClientIds.mockReturnValue(['group-cindy:a:1']);
    input.getPendingSteerAcceptance.mockReturnValue(ack.promise);
    input.onTurnEvent.mockImplementation(() => { input.getPendingSteerAcceptance.mockReturnValue(undefined); });
    h.emit(event('done', { result: 'answer' }, { sessionTurnGeneration: 7 }));
    await microtasks();
    expect(input.getPendingSteerAcceptance).toHaveBeenCalledExactlyOnceWith('task', 'group-cindy:b:1', 7);
    expect(settleLaneTurn.mock.calls[0]![0].pendingSteerAcceptance).toBe(ack.promise);
    ack.resolve(true);
    await h.dispose();
  });

  it('leaves a group turn without a recorded input to the accepted-turn fallback', async () => {
    const h = harness();
    const settleLaneTurn = vi.fn(async (_terminal: BotGroupLaneTerminal) => true);
    (h.deps as unknown as { botGroupChatServiceHolder: unknown }).botGroupChatServiceHolder = { settleLaneTurn };
    h.deps.agentInputCoordinatorHolder.getActiveInputClientId.mockReturnValue(null);
    h.deps.agentInputCoordinatorHolder.getActiveInputClientIds.mockReturnValue([]);
    h.emit(event('done', { result: 'answer' }));
    await microtasks();
    expect(settleLaneTurn).toHaveBeenCalledOnce();
    expect(settleLaneTurn.mock.calls[0]![0]).toMatchObject({ activeInputClientId: null, activeInputClientIds: undefined });
    await h.dispose();
  });

  it.each([
    [{ type: 'acp/prompt_end', status: 'completed', stopReason: 'max_tokens' }, 'max_tokens'],
    [{ type: 'acp/prompt_end', status: 'completed', stopReason: 'max_turn_requests' }, 'max_turn_requests'],
    [{ status: 'failed' }, 'Turn ended with status: failed'],
  ] as const)('keeps the group-lane failure status for %j separate from partial output', async (data, summary) => {
    const h = harness();
    const settleLaneTurn = vi.fn(async () => true);
    (h.deps as unknown as { botGroupChatServiceHolder: unknown }).botGroupChatServiceHolder = { settleLaneTurn };
    h.deps.agentInputCoordinatorHolder.getActiveInputClientId.mockReturnValue('bot-group:g1:turn:bot-a');
    h.emit(event('done', { ...data, result: 'partial' }));
    await microtasks();
    expect(settleLaneTurn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      activeInputClientId: 'bot-group:g1:turn:bot-a', outcome: 'error', resultText: 'partial',
      failureCode: 'RUNTIME_ERROR',
      failureDiagnostic: expect.objectContaining({ stage: 'runtime', summary }),
    }));
    await h.dispose();
  });

  it.each([
    [{ type: 'acp/prompt_end', status: 'cancelled', stopReason: 'cancelled' }],
    [{ raw: { status: 'interrupted' } }],
    [{ cancelled: true }],
  ])('settles an interrupted group turn (%j) as a cancellation without its partial output', async data => {
    const h = harness();
    const settleLaneTurn = vi.fn(async () => true);
    (h.deps as unknown as { botGroupChatServiceHolder: unknown }).botGroupChatServiceHolder = { settleLaneTurn };
    h.deps.agentInputCoordinatorHolder.getActiveInputClientId.mockReturnValue('bot-group:g1:turn:bot-a');
    h.emit(event('done', { ...data, result: 'partial' }));
    await microtasks();
    expect(settleLaneTurn).toHaveBeenCalledExactlyOnceWith({
      sessionId: 'task', activeInputClientId: 'bot-group:g1:turn:bot-a', activeInputClientIds: expect.any(Array),
      outcome: 'done', resultText: '', interrupted: true,
    });
    await h.dispose();
  });

  it('keeps the failure status while group recovery is pending', async () => {
    const h = harness();
    const settleLaneTurn = vi.fn(async () => true);
    (h.deps as unknown as { botGroupChatServiceHolder: unknown }).botGroupChatServiceHolder = { settleLaneTurn };
    h.deps.agentInputCoordinatorHolder.getActiveInputClientId.mockReturnValue('bot-group:g1:turn:bot-a');
    h.deps.agentInputCoordinatorHolder.isAutoResumePending.mockReturnValue(true);
    h.emit(event('error', { isTerminal: true, status: 'interrupted' }));
    await microtasks();
    expect(settleLaneTurn).not.toHaveBeenCalled();
    expect(h.deps.autoResumeBookkeeping.stashBotGroupSuppressedTerminal).toHaveBeenCalledWith('task', expect.objectContaining({
      outcome: 'error', resultText: '', failureCode: 'RUNTIME_ERROR',
      failureDiagnostic: expect.objectContaining({ summary: 'Turn ended with status: interrupted' }),
    }));
    await h.dispose();
  });

  it.each([
    ['end_turn', 'completed', 'error'],
    ['cancelled', 'cancelled', 'done'],
  ] as const)('settles an ACP approval denial that ends as %s (%s) with outcome %s for the group', async (stopReason, status, outcome) => {
    const h = harness();
    const settleLaneTurn = vi.fn(async () => true);
    (h.deps as unknown as { botGroupChatServiceHolder: unknown }).botGroupChatServiceHolder = { settleLaneTurn };
    h.deps.agentInputCoordinatorHolder.getActiveInputClientId.mockReturnValue('bot-group:g1:turn:bot-a');
    h.emit(event('done', {
      type: 'acp/prompt_end', status, stopReason, result: 'Denied', replyDelivered: true,
      is_error: true, reason: 'MCP_APPROVAL_AUTO_BLOCKED',
    }));
    await microtasks();
    expect(settleLaneTurn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ outcome, resultText: 'Denied' }));
    await h.dispose();
  });

  it.each([false, true])('preserves a confirmed Codex budget error for the group notice (recovery pending=%s)', async pending => {
    const h = harness();
    const settleLaneTurn = vi.fn(async (_terminal: BotGroupLaneTerminal) => true);
    (h.deps as unknown as { botGroupChatServiceHolder: unknown }).botGroupChatServiceHolder = { settleLaneTurn };
    const clientId = 'bot-group:g1:turn:bot-a';
    h.deps.agentInputCoordinatorHolder.getActiveInputClientId.mockReturnValue(clientId);
    const activeInputClientIds = ['group-task:other:1', clientId];
    h.deps.agentInputCoordinatorHolder.getActiveInputClientIds.mockReturnValue(activeInputClientIds);
    h.deps.agentInputCoordinatorHolder.isAutoResumePending.mockReturnValue(pending);
    h.emit(event('error', {
      isTerminal: true, willRetry: false, reason: 'request_budget_exceeded', message: 'This request exceeds the available budget.',
    }));
    await microtasks();
    const terminal = expect.objectContaining({ activeInputClientId: clientId, activeInputClientIds, outcome: 'error', failureCode: 'QUOTA_EXCEEDED' });
    if (pending) {
      expect(h.deps.autoResumeBookkeeping.stashBotGroupSuppressedTerminal).toHaveBeenCalledWith('task', terminal);
      expect(settleLaneTurn).not.toHaveBeenCalled();
    } else {
      expect(settleLaneTurn).toHaveBeenCalledExactlyOnceWith(terminal);
      expect(h.deps.autoResumeBookkeeping.stashBotGroupSuppressedTerminal).not.toHaveBeenCalled();
    }
    await h.dispose();
  });

  it('settles a recovered group reply against its original input and holds recoverable failures', async () => {
    const h = harness();
    const settleLaneTurn = vi.fn(async () => true);
    (h.deps as unknown as { botGroupChatServiceHolder: unknown }).botGroupChatServiceHolder = { settleLaneTurn };
    h.deps.agentInputCoordinatorHolder.getActiveInputClientId.mockReturnValue('retry-receipt');
    h.deps.agentInputCoordinatorHolder.getAcceptedInputProvenance.mockReturnValue({
      clientId: 'retry-receipt', autoResume: true, retrySourceClientId: 'bot-group:g1:turn:bot-a',
    });
    h.deps.agentInputCoordinatorHolder.onTurnEvent.mockImplementation(() => {
      h.deps.agentInputCoordinatorHolder.getActiveInputClientId.mockReturnValue(null);
    });
    h.emit(event('done', { result: 'Recovered reply' }));
    await microtasks();
    expect(settleLaneTurn).toHaveBeenCalledWith(expect.objectContaining({
      activeInputClientId: 'bot-group:g1:turn:bot-a', outcome: 'done', resultText: 'Recovered reply',
    }));
    settleLaneTurn.mockClear();
    h.deps.agentInputCoordinatorHolder.getActiveInputClientId.mockReturnValue('retry-receipt');
    h.deps.agentInputCoordinatorHolder.isAutoResumePending.mockReturnValue(true);
    h.emit(event('error', { isTerminal: true, codexErrorInfo: 'responseStreamDisconnected' }));
    await microtasks();
    expect(settleLaneTurn).not.toHaveBeenCalled();
    expect(h.deps.autoResumeBookkeeping.stashBotGroupSuppressedTerminal).toHaveBeenCalledWith('task', expect.objectContaining({
      activeInputClientId: 'bot-group:g1:turn:bot-a', outcome: 'error', failureCode: 'NETWORK_ERROR',
    }));
    await h.dispose();
  });

  it.each(['continued', 'rejected'] as const)('holds a persisted group capacity terminal through handoff: %s', async outcome => {
    const h = harness();
    const settleLaneTurn = vi.fn(async (_terminal: BotGroupLaneTerminal) => true);
    (h.deps as unknown as { botGroupChatServiceHolder: unknown }).botGroupChatServiceHolder = { settleLaneTurn };
    const held = createProviderGroupHeldWorkerTerminals<{
      orcaTerminal: OrcaSuppressedTerminal;
      groupTerminal: BotGroupLaneTerminal | null;
    }>({
      ownerKey: () => 'account',
      deliver: (_sessionId, terminal) => {
        if (terminal.groupTerminal) void settleLaneTurn(terminal.groupTerminal);
      },
    });
    const adapters = h.deps as unknown as {
      stashProviderGroupHeldError: NonNullable<SessionEventDependencies['stashProviderGroupHeldError']>;
      stashProviderGroupHeldWorkerTerminal: NonNullable<SessionEventDependencies['stashProviderGroupHeldWorkerTerminal']>;
    };
    adapters.stashProviderGroupHeldError = () => true;
    adapters.stashProviderGroupHeldWorkerTerminal = (sessionId, holdId, orcaTerminal, groupTerminal) =>
      held.stash(sessionId, holdId, { orcaTerminal, groupTerminal: groupTerminal ?? null });
    const inputId = 'bot-group:g1:turn:bot-a';
    h.deps.agentInputCoordinatorHolder.getActiveInputClientId.mockReturnValue(inputId);
    h.deps.agentInputCoordinatorHolder.getProviderGroupSwitchHoldId.mockReturnValue(3);
    h.emit(event('error', { message: 'model at capacity', reason: 'upstream-overload' }, { sessionTurnGeneration: 4 }));
    h.deps.agentInputCoordinatorHolder.getActiveInputClientId.mockReturnValue('new-input');
    h.deps.autoResumeBookkeeping.consumeFailedTurnCompletionTail.mockReturnValueOnce(true);
    h.emit(event('done', {}, { sessionTurnGeneration: 4 }));
    await microtasks();
    expect(settleLaneTurn).not.toHaveBeenCalled();
    expect(held.has('task', 3)).toBe(true);
    if (outcome === 'continued') {
      held.discard('task', 3);
      h.deps.agentInputCoordinatorHolder.getProviderGroupSwitchHoldId.mockReturnValue(null);
      h.deps.agentInputCoordinatorHolder.getAcceptedInputProvenance.mockReturnValue({
        clientId: 'new-input', autoResume: true, retrySourceClientId: inputId,
      });
      h.emit(event('done', { result: 'Recovered reply' }, { sessionTurnGeneration: 5 }));
    }
    held.release('task', 3);
    held.release('task', 3);
    await microtasks();
    expect(settleLaneTurn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      activeInputClientId: inputId,
      ...(outcome === 'continued'
        ? { outcome: 'done', resultText: 'Recovered reply' }
        : { outcome: 'error', failureCode: 'UPSTREAM_OVERLOADED' }),
    }));
    await h.dispose();
  });

  it('waits for the streamed group reply to persist and keeps the finished input identity', async () => {
    const h = harness();
    let finishWrite!: () => void;
    const writing = new Promise<void>(resolve => { finishWrite = resolve; });
    effects.fn('drainPersistQueue').mockReturnValue(writing);
    effects.fn('consumeLastAssistantPersistId').mockReturnValue('group-reply');
    const settleLaneTurn = vi.fn(async () => true);
    (h.deps as unknown as { botGroupChatServiceHolder: unknown }).botGroupChatServiceHolder = { settleLaneTurn };
    h.deps.agentInputCoordinatorHolder.getActiveInputClientId.mockReturnValue('bot-group:g1:turn:bot-a');
    h.emit(event('done', { result: '' }));
    h.deps.agentInputCoordinatorHolder.getActiveInputClientId.mockReturnValue('bot-group:g1:next:bot-a');
    await microtasks();
    expect(settleLaneTurn).not.toHaveBeenCalled();
    finishWrite();
    await microtasks();
    expect(settleLaneTurn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      sessionId: 'task', activeInputClientId: 'bot-group:g1:turn:bot-a', outcome: 'done',
      resultText: '', resultMessageClientId: 'group-reply',
    }));
    await h.dispose();
  });

  it.each(['reply', 'failure'])('does not delay a group %s that needs no persisted-text fallback', async kind => {
    const h = harness();
    let finishWrite!: () => void;
    effects.fn('drainPersistQueue').mockReturnValue(new Promise<void>(resolve => { finishWrite = resolve; }));
    effects.fn('consumeLastAssistantPersistId').mockReturnValue('group-reply');
    const settleLaneTurn = vi.fn(async () => true);
    (h.deps as unknown as { botGroupChatServiceHolder: unknown }).botGroupChatServiceHolder = { settleLaneTurn };
    h.emit(kind === 'reply' ? event('done', { result: 'Ready' }) : event('error', { isTerminal: true, errorStatus: 401 }));
    await microtasks();
    expect(settleLaneTurn).toHaveBeenCalledOnce();
    finishWrite();
    await microtasks();
    await h.dispose();
  });

  it.each([
    [{ message: 'Authorization: [REDACTED]', errorStatus: 429, usageLimit: true }, 'QUOTA_EXCEEDED'],
    [{ errorStatus: 401 }, 'AUTH_REQUIRED'],
    [{ sdkError: 'authentication_failed' }, 'AUTH_REQUIRED'],
    [{ sdkError: 'rate_limit', errorStatus: 429, usageLimit: true }, 'RATE_LIMITED'],
    [{ codexErrorInfo: 'usageLimitExceeded', message: '[REDACTED]' }, 'QUOTA_EXCEEDED'],
    [{ codexErrorInfo: 'sessionBudgetExceeded', message: '[REDACTED]' }, 'QUOTA_EXCEEDED'],
    [{ codexErrorInfo: 'unauthorized', message: '[REDACTED]' }, 'AUTH_REQUIRED'],
    [{ codexErrorInfo: 'responseStreamDisconnected', message: '[REDACTED]' }, 'NETWORK_ERROR'],
    [{ reason: 'turn_no_event_timeout', message: '[REDACTED]' }, 'RUNTIME_TIMEOUT'],
    [{ reason: 'bridge_turn_no_event_timeout', message: '[REDACTED]' }, 'RUNTIME_TIMEOUT'],
    [{ reason: 'upstream_response_idle_timeout', message: '[REDACTED]' }, 'RUNTIME_TIMEOUT'],
    [{ reason: 'bridge_upstream_response_idle_timeout', message: '[REDACTED]' }, 'RUNTIME_TIMEOUT'],
  ])('settles a group terminal error with the safe category from structured signals %j', async (data, failureCode) => {
    const h = harness();
    const settleLaneTurn = vi.fn(async () => true);
    (h.deps as unknown as { botGroupChatServiceHolder: unknown }).botGroupChatServiceHolder = { settleLaneTurn };
    h.deps.agentInputCoordinatorHolder.getActiveInputClientId.mockReturnValue('bot-group:g1:turn:bot-a');
    h.emit(event('error', { ...data, isTerminal: true }));
    await microtasks();
    expect(settleLaneTurn).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'task', activeInputClientId: 'bot-group:g1:turn:bot-a', outcome: 'error', failureCode,
    }));
    await h.dispose();
  });

  it('keeps native compaction in the current runtime while allowing explicit resource refresh', async () => {
    const h = harness();
    const close = vi.fn(async () => {});
    const bootstrap = vi.fn(async () => {});
    const coordinator = createBotCompactRuntimeRefreshCoordinator({
      hasPendingInteraction: () => false,
      refresh: async () => { await close(); await bootstrap(); return 'refreshed'; },
    });
    h.deps.botCompactRuntimeRefreshCoordinator.noteBoundary = vi.fn(coordinator.noteBoundary);
    h.deps.attemptBotCompactRuntimeRefresh.mockImplementation(() => { void coordinator.attempt(h.session); });
    h.emit(event('compact_boundary'));
    expect(h.deps.botCompactRuntimeRefreshCoordinator.noteBoundary).not.toHaveBeenCalled();
    expect(h.deps.wireNoteMemory.compact).toHaveBeenCalledWith('task');
    expect(h.deps.attemptBotCompactRuntimeRefresh).not.toHaveBeenCalled();
    h.deps.agentInputCoordinatorHolder.getQueueControlSnapshot.mockReturnValue({ pendingQueue: [{}] });
    h.emit(event('done', { result: 'first result' }));
    await microtasks();
    expect(h.deps.attemptBotCompactRuntimeRefresh).toHaveBeenCalledWith(h.session, 'event:done');
    expect(close).not.toHaveBeenCalled();
    expect(bootstrap).not.toHaveBeenCalled();
    coordinator.noteBoundary(h.session);
    await coordinator.attempt(h.session);
    expect(close).toHaveBeenCalledOnce();
    expect(bootstrap).toHaveBeenCalledOnce();
    await h.dispose();
  });
});

it('captures task completion inputs before queue advancement and binds only a successful final', async () => {
  const h = harness();
  h.deps.agentInputCoordinatorHolder.getActiveInputClientIds.mockReturnValue(['bot-delegation-completion:a', 'human']);
  h.deps.agentInputCoordinatorHolder.onTurnEvent.mockImplementation(() => {
    h.deps.agentInputCoordinatorHolder.getActiveInputClientIds.mockReturnValue(['bot-delegation-completion:next']);
  });
  effects.fn('consumeLastTopLevelAssistantPersistId').mockReturnValueOnce('summary');
  h.emit(event('done', { status: 'completed', result: 'Summary' }));
  expect(effects.fn('markAssistantTurnCompleted')).toHaveBeenCalledWith('task', 'summary', undefined, ['bot-delegation-completion:a']);
  await h.dispose();
});


it.each([
  { sessionInstanceId: 'rebuilt', sessionTurnGeneration: 1, nonCache: false },
  { sessionInstanceId: 'old', sessionTurnGeneration: 2, nonCache: false },
  { sessionInstanceId: 'rebuilt', sessionTurnGeneration: 1, nonCache: true },
])('surfaces a new retry terminal while recovery acceptance is pending: %j', async identity => {
  const h = harness();
  h.activity.setSessionInTurn('task', true);
  const replayAccepted = deferred<boolean>();
  const rollover = createContextOverflowRollover({} as never);
  rollover.tryRecover = vi.fn(() => replayAccepted.promise);
  (h.deps as { contextOverflowRolloverHolder: unknown }).contextOverflowRolloverHolder = rollover;
  const rejection = { reason: 'unsupported-request-option', message: '400: Unsupported parameter(s): prompt_cache_key' };
  h.emit(event('error', rejection, { sessionInstanceId: 'old', sessionTurnGeneration: 1 }));
  h.emit(event('error', rejection, { sessionInstanceId: 'old', sessionTurnGeneration: 1 }));
  expect(effects.fn('onTurnErrorEvent')).not.toHaveBeenCalled();
  h.emit(event('error', identity.nonCache ? { isTerminal: true, message: 'Network failure' } : rejection, identity));
  replayAccepted.resolve(true);
  await microtasks();
  expect(effects.fn('onTurnErrorEvent')).toHaveBeenCalledTimes(1);
  expect(effects.fn('broadcast').mock.calls.some(call => call[1]?.event?.sessionInstanceId === identity.sessionInstanceId
    && call[1]?.event?.sessionTurnGeneration === identity.sessionTurnGeneration)).toBe(true);
  expect(rollover.tryRecover).toHaveBeenCalledTimes(1);
  expect(h.deps.overflowSuppressedBroadcasts.size).toBe(0);
  await h.dispose();
});


it.each([true, false])('settles only the claimed broadcast after duplicate terminals (recovered=%s)', async recovered => {
  const h = harness();
  h.activity.setSessionInTurn('task', true);
  const result = deferred<boolean>();
  const rollover = createContextOverflowRollover({} as never);
  rollover.tryRecover = vi.fn(() => result.promise);
  (h.deps as { contextOverflowRolloverHolder: unknown }).contextOverflowRolloverHolder = rollover;
  const rejection = { reason: 'unsupported-request-option', message: '400: Unsupported parameter(s): prompt_cache_key' };
  const identity = { sessionInstanceId: 'old', sessionTurnGeneration: 1 };
  h.emit(event('error', rejection, identity));
  h.emit(event('error', rejection, identity));
  const other = { event: event('error', rejection, { sessionInstanceId: 'other', sessionTurnGeneration: 2 }) };
  h.deps.overflowSuppressedBroadcasts.set('task', other as never);
  result.resolve(recovered);
  await microtasks();
  expect(h.deps.overflowSuppressedBroadcasts.get('task')).toBe(other);
  expect(effects.fn('onTurnErrorEvent')).toHaveBeenCalledTimes(recovered ? 0 : 1);
  if (!recovered) expect(effects.fn('broadcast').mock.calls.some(call => call[1]?.event?.sessionInstanceId === 'old')).toBe(true);
  await h.dispose();
});

it.each([
  'direct', 'queued', 'no result', 'no execution', 'stale event', 'stale terminal', 'invalid reset', 'remote', 'stop', 'takeover', 'ineligible',
] as const)(
  'continues a local ACP Lead after a quota reset (%s)', async scenario => {
    vi.useFakeTimers();
    const h = harness(undefined, 'acp');
    h.deps.redactEventForRenderer.mockImplementation(value => value);
    const { session } = h;
    const id = session.id;
    const resetAt = Date.now() + 120_000;
    const resumeAt = resetAt + 75_000;
    let eligible = true;
    let generation = 1;
    const send = vi.fn<ConstructorParameters<typeof AgentInputCoordinator>[0]['sendToAgent']>(
      async (_id, _message, _createOpts, opts) => {
        opts.onVendorTurnReserved?.(generation);
        await opts.persistUserMessage?.onPersisted?.();
        return { kind: 'session-dispatch', source: 'acp', dispatched: true };
      },
    );
    const coordinator: AgentInputCoordinator = new AgentInputCoordinator({
      closeSessionForRebuild: async () => {},
      sendToAgent: send, steerToAgent: vi.fn(), abortSession: vi.fn(async () => {}), createUserMessage: vi.fn(), touchUserSend: vi.fn(async () => {}),
      emitProjection: vi.fn(), isTurnRunning: () => false, hasPendingInteraction: () => false,
      getAgentKind: () => scenario === 'queued' ? 'acp' : null, getSdkSessionId: async () => 'native',
      getTurnSessionIdentity: () => session, getTurnGeneration: () => generation,
      hasAssistantProgressAfter: async () => scenario === 'queued',
      onUsageLimitedTurnError: (id, signals, _item, token) => {
        const liveAcpResetAt = coordinator.isDirectAcpLeadUsageLimitRecovery(id, token) ? signals.usageResetAt : undefined;
        void usage.onTurnError(id, signals, token, { liveAcpResetAt });
      },
    });
    const canSwitchAccount = vi.fn(async () => false);
    const saveWait = vi.fn(async () => true);
    const usage = new UsageLimitAutoResume({
      now: Date.now, random: () => 0.5, setTimer: setTimeout, clearTimer: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
      canSwitchAccount, saveWait,
      isEligible: async () => eligible, resolveResetAt: async (_id, signals) => signals.usageResetAt ?? null,
      arm: (id, token, at) => coordinator.armUsageLimitWait(id, token, at),
      isCurrent: (id, token) => coordinator.isUsageLimitWaitCurrent(id, token),
      cancel: (id, token) => { coordinator.cancelUsageLimitWait(id, token); },
      continueSession: (id, token, info) => coordinator.continueAfterUsageLimitReset(id, token, info),
      log: () => {},
    });
    Object.assign(h.dependencies, { agentInputCoordinatorHolder: coordinator });
    const input: AgentInputQueuedMessage = {
      clientId: 'report', text: 'review requires changes', persistedContent: 'review requires changes',
      origin: { kind: 'orca', senderLabel: 'Reviewer', displayText: 'review requires changes' },
      autoReviewUserText: { kind: 'delegated-continuation' },
      model: 'fixture', effort: '', workingDir: '/unused', permissionMode: 'auto',
      createOpts: { agentKind: scenario === 'queued' ? 'acp' : 'claude-code', model: 'fixture', workingDir: '/unused', orcaRole: 'lead',
        ...(scenario === 'remote' ? { remoteHostId: 'remote-fixture' } : {}) },
      chatMessage: { clientId: 'report', role: 'user', content: 'review requires changes', createdAt: new Date().toISOString() },
    };
    const identity = { source: undefined, sessionInstanceId: session.instanceId, sessionTurnGeneration: generation };
    try {
      if (scenario === 'queued') {
        coordinator.enqueue(id, input);
        await vi.advanceTimersByTimeAsync(0);
        expect(send).toHaveBeenCalledTimes(1);
      } else {
        coordinator.rememberDirectLeadReport(session, generation, input, coordinator.getInputAbortSignal(id)).confirm?.();
      }
      const toolIdentity = scenario === 'stale event' ? { ...identity, sessionTurnGeneration: 0 } : identity;
      if (scenario !== 'no execution') h.emit(event('tool_use', { toolUseId: 'tool', toolName: 'Read', input: {} }, toolIdentity));
      if (scenario !== 'no result' && scenario !== 'no execution') {
        h.emit(event('tool_result_full', { toolUseId: 'tool', fullText: 'result', isError: false }, toolIdentity));
        h.emit(event('tool_result', { summary: 'done', toolUseIds: ['tool'] }, toolIdentity));
      }
      const terminal = scenario === 'stale terminal' ? { ...identity, sessionTurnGeneration: 0 } : identity;
      h.emit(event('error', { message: 'ACP quota reached', reason: 'acp-usage-limit',
        usageResetAt: scenario === 'invalid reset' ? Date.now() - 1 : resetAt, isTerminal: true }, terminal));
      h.emit(event('done', {}, terminal));
      await vi.advanceTimersByTimeAsync(0);
      const armed = ['direct', 'queued', 'stop', 'takeover', 'ineligible'].includes(scenario);
      expect(coordinator.getProjection(id).usageLimitWait).toEqual(armed ? { resumeAt } : null);
      expect(canSwitchAccount).toHaveBeenCalledTimes(scenario === 'queued' ? 1 : 0);
      expect(saveWait).toHaveBeenCalledTimes(scenario === 'queued' ? 1 : 0);
      if (scenario === 'stop') coordinator.stop(id);
      if (scenario === 'takeover') generation++;
      if (scenario === 'ineligible') eligible = false;
      await vi.advanceTimersByTimeAsync(resumeAt - Date.now() - 1);
      expect(send).toHaveBeenCalledTimes(scenario === 'queued' ? 1 : 0);
      await vi.advanceTimersByTimeAsync(1);
      await vi.advanceTimersByTimeAsync(300_000);
      expect(coordinator.getProjection(id).usageLimitWait).toBeNull();
      for (const [, , opts] of send.mock.calls) expect(opts.agentKind).toBe('acp');
      const messages = send.mock.calls.map(call => call[1]);
      if (scenario === 'queued') expect(messages.shift()).toEqual({ type: 'user', content: input.text });
      expect(messages).toEqual(scenario === 'direct' || scenario === 'queued'
        ? [{ type: 'user', content: CONTINUE_AFTER_ERROR_PROMPT }] : []);
    } finally {
      usage.dispose();
      coordinator.onSessionClosed(id);
      await h.dispose();
      vi.useRealTimers();
    }
  },
);

it('continues a local ACP Lead after a quota reset when the errored runtime self-closes', async () => {
  vi.useFakeTimers();
  const pushed: Array<AgentEvent | null> = [];
  const wakeup: { current: (() => void) | null } = { current: null };
  let running = false;
  const handle = {
    id: 'provider', agentKind: 'acp', model: 'fixture',
    send: vi.fn(async () => { running = true; }),
    close: vi.fn(async () => { pushed.push(null); wakeup.current?.(); }),
    isTurnRunning: () => running,
    setInteractionResolver: vi.fn(),
    async *events() {
      for (;;) {
        while (pushed.length === 0) await new Promise<void>((resolve) => { wakeup.current = resolve; });
        const next = pushed.shift()!;
        if (next === null) return;
        if (next.type === 'done'
          || (next.type === 'error' && (next.data as { isTerminal?: boolean } | null)?.isTerminal === true)) running = false;
        yield next;
      }
    },
  } as unknown as AgentSessionHandle;
  const h = harness(handle, 'acp');
  h.deps.redactEventForRenderer.mockImplementation(value => value);
  const id = h.session.id;
  const resetAt = Date.now() + 120_000;
  const resumeAt = resetAt + 75_000;
  const generation = 1;
  let liveSession: Session | null = h.session;
  const send = vi.fn<ConstructorParameters<typeof AgentInputCoordinator>[0]['sendToAgent']>(
    async (_id, _message, _createOpts, opts) => {
      opts.onVendorTurnReserved?.(generation);
      await opts.persistUserMessage?.onPersisted?.();
      return { kind: 'session-dispatch', source: 'acp', dispatched: true };
    },
  );
  const coordinator: AgentInputCoordinator = new AgentInputCoordinator({
    closeSessionForRebuild: async () => {},
    sendToAgent: send, steerToAgent: vi.fn(), abortSession: vi.fn(async () => {}), createUserMessage: vi.fn(), touchUserSend: vi.fn(async () => {}),
    emitProjection: vi.fn(), isTurnRunning: () => h.session.isTurnRunning(), hasPendingInteraction: () => false,
    getAgentKind: () => null, getSdkSessionId: async () => 'native',
    getTurnSessionIdentity: () => liveSession,
    getTurnGeneration: () => liveSession?.getTurnGeneration() ?? null,
    hasAssistantProgressAfter: async () => false,
    onUsageLimitedTurnError: (sid, signals, _item, token) => {
      const liveAcpResetAt = coordinator.isDirectAcpLeadUsageLimitRecovery(sid, token) ? signals.usageResetAt : undefined;
      void usage.onTurnError(sid, signals, token, liveAcpResetAt !== undefined ? { liveAcpResetAt } : undefined);
    },
  });
  const usage = new UsageLimitAutoResume({
    now: Date.now, random: () => 0.5, setTimer: setTimeout, clearTimer: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
    canSwitchAccount: async () => false, saveWait: async () => true,
    isEligible: async () => true, resolveResetAt: async (_id, signals) => signals.usageResetAt ?? null,
    arm: (sid, token, at) => coordinator.armUsageLimitWait(sid, token, at),
    isCurrent: (sid, token) => coordinator.isUsageLimitWaitCurrent(sid, token),
    cancel: (sid, token) => { coordinator.cancelUsageLimitWait(sid, token); },
    continueSession: (sid, token, info) => coordinator.continueAfterUsageLimitReset(sid, token, info),
    log: () => {},
  });
  const deps = { ...h.dependencies, redactEventForRenderer: (value: AgentEvent) => value, agentInputCoordinatorHolder: coordinator };
  const wire = h.session.onEvent(value => handleSessionEvent(deps, h.session, value));
  const input: AgentInputQueuedMessage = {
    clientId: 'report', text: 'review requires changes', persistedContent: 'review requires changes',
    origin: { kind: 'orca', senderLabel: 'Reviewer', displayText: 'review requires changes' },
    autoReviewUserText: { kind: 'delegated-continuation' },
    model: 'fixture', effort: '', workingDir: '/unused', permissionMode: 'auto',
    createOpts: { agentKind: 'claude-code', model: 'fixture', workingDir: '/unused', orcaRole: 'lead' },
    chatMessage: { clientId: 'report', role: 'user', content: 'review requires changes', createdAt: new Date().toISOString() },
  };
  let closedCleanupPreserved = false;
  let cleaned = false;
  const offStatus = h.session.onStatusChange((status) => {
    if (status !== 'closed' || cleaned) return;
    cleaned = true;
    const runtimeSelfClose = h.session.wasClosedByRuntime();
    const preserveAutoResumeIntent = runtimeSelfClose && coordinator.hasUsageLimitRecovery(id);
    closedCleanupPreserved = preserveAutoResumeIntent;
    runSessionCloseCleanup(preserveAutoResumeIntent, {
      cleanupInteractions: () => {},
      preserveAutoResume: () => {},
      resetAutoResume: () => { usage.noteSessionClosed(id); },
      shouldPreserveInputBoundary: () => false,
      closeInputCoordinator: (options) => coordinator.onSessionClosed(id, { ...options, wakeQueuedInput: runtimeSelfClose }),
      cleanupRuntimeState: () => { liveSession = null; },
    });
  });
  try {
    const directSend = h.session.send('review requires changes', {
      onAccepted: () => {
        coordinator.rememberDirectLeadReport(h.session, h.session.getTurnGeneration(), input, coordinator.getInputAbortSignal(id));
      },
    });
    expect(await directSend).toEqual({ accepted: true });
    const identity = { sessionInstanceId: h.session.instanceId, sessionTurnGeneration: generation };
    pushed.push(
      event('tool_use', { toolUseId: 'tool', toolName: 'Edit', input: {} }, identity),
      event('tool_result_full', { toolUseId: 'tool', fullText: 'ok', isError: false }, identity),
      event('tool_result', { summary: 'done', toolUseIds: ['tool'] }, identity),
      event('error', { message: 'ACP quota reached', reason: 'acp-usage-limit', usageResetAt: resetAt, isTerminal: true }, identity),
    );
    wakeup.current?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(coordinator.getProjection(id).usageLimitWait).toEqual({ resumeAt });
    await vi.advanceTimersByTimeAsync(300);
    expect(cleaned).toBe(true);
    expect(h.session.wasClosedByRuntime()).toBe(true);
    expect(closedCleanupPreserved).toBe(true);
    await vi.advanceTimersByTimeAsync(resumeAt - Date.now() + 300_000);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![1]).toEqual({ type: 'user', content: CONTINUE_AFTER_ERROR_PROMPT });
    expect(send.mock.calls[0]![2].agentKind).toBe('acp');
    expect(coordinator.getProjection(id)).toMatchObject({ usageLimitWait: null, error: null });
  } finally {
    offStatus();
    wire();
    usage.dispose();
    coordinator.onSessionClosed(id);
    await h.dispose();
    vi.useRealTimers();
  }
});

it.each(['agent switch', 'device switch', 'archived'] as const)(
  'does not continue a self-closed local ACP Lead after %s', async scenario => {
    vi.useFakeTimers();
    const pushed: Array<AgentEvent | null> = [];
    const wakeup: { current: (() => void) | null } = { current: null };
    let running = false;
    const handle = {
      id: 'provider', agentKind: 'acp', model: 'fixture',
      send: vi.fn(async () => { running = true; }),
      close: vi.fn(async () => { pushed.push(null); wakeup.current?.(); }),
      isTurnRunning: () => running,
      setInteractionResolver: vi.fn(),
      async *events() {
        for (;;) {
          while (pushed.length === 0) await new Promise<void>((resolve) => { wakeup.current = resolve; });
          const next = pushed.shift()!;
          if (next === null) return;
          if (next.type === 'done'
            || (next.type === 'error' && (next.data as { isTerminal?: boolean } | null)?.isTerminal === true)) running = false;
          yield next;
        }
      },
    } as unknown as AgentSessionHandle;
    const h = harness(handle, 'acp');
    h.deps.redactEventForRenderer.mockImplementation(value => value);
    const id = h.session.id;
    const resetAt = Date.now() + 120_000;
    const resumeAt = resetAt + 75_000;
    const generation = 1;
    let liveSession: Session | null = h.session;
    const row = {
      status: 'active', agentKind: 'acp', providerId: null as string | null, model: 'fixture',
      agentDeviceId: null as string | null, remoteHostId: null as string | null,
      clearedAt: null as number | null, userSendAt: null as number | null,
    };
    const send = vi.fn<ConstructorParameters<typeof AgentInputCoordinator>[0]['sendToAgent']>(
      async (_id, _message, _createOpts, opts) => {
        opts.onVendorTurnReserved?.(generation);
        await opts.persistUserMessage?.onPersisted?.();
        return { kind: 'session-dispatch', source: 'acp', dispatched: true };
      },
    );
    const coordinator: AgentInputCoordinator = new AgentInputCoordinator({
      closeSessionForRebuild: async () => {},
      sendToAgent: send, steerToAgent: vi.fn(), abortSession: vi.fn(async () => {}), createUserMessage: vi.fn(), touchUserSend: vi.fn(async () => {}),
      emitProjection: vi.fn(), isTurnRunning: () => h.session.isTurnRunning(), hasPendingInteraction: () => false,
      getAgentKind: () => null, getSdkSessionId: async () => 'native',
      getTurnSessionIdentity: () => liveSession,
      getTurnGeneration: () => liveSession?.getTurnGeneration() ?? null,
      hasAssistantProgressAfter: async () => false,
      onUsageLimitedTurnError: (sid, signals, _item, token) => {
        if (!coordinator.isDirectAcpLeadUsageLimitRecovery(sid, token) || signals.usageResetAt === undefined) return;
        const savedAt = Date.now();
        void (async () => {
          if (row.status !== 'active') {
            coordinator.cancelUsageLimitWait(sid, token);
            return;
          }
          await usage.onTurnError(sid, signals, token, {
            liveAcpResetAt: signals.usageResetAt,
            liveAcpGuard: { savedAt, route: usageLimitSavedRoute(row) },
          });
        })();
      },
    });
    const eligibility = createAutomaticContinueEligibility({
      ownerEpoch: () => 'owner',
      isPaused: sid => coordinator.isExecutionPaused(sid),
      readSession: async () => ({ ...row }),
      isShared: () => false,
      goalOwnsRecovery: async () => false,
      readCompanion: async () => null,
      ownsCompanionInput: () => false,
    });
    const usage = new UsageLimitAutoResume({
      now: Date.now, random: () => 0.5, setTimer: setTimeout, clearTimer: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
      canSwitchAccount: async () => false, saveWait: async () => true,
      isEligible: eligibility.usageLimit,
      isLiveAcpWaitValid: async (_sid, guard) => isUsageLimitWaitRowCurrent({ ...row }, guard),
      resolveResetAt: async (_id, signals) => signals.usageResetAt ?? null,
      arm: (sid, token, at) => coordinator.armUsageLimitWait(sid, token, at),
      isCurrent: (sid, token) => coordinator.isUsageLimitWaitCurrent(sid, token),
      cancel: (sid, token) => { coordinator.cancelUsageLimitWait(sid, token); },
      continueSession: (sid, token, info) => coordinator.continueAfterUsageLimitReset(sid, token, info),
      log: () => {},
    });
    const deps = { ...h.dependencies, redactEventForRenderer: (value: AgentEvent) => value, agentInputCoordinatorHolder: coordinator };
    const wire = h.session.onEvent(value => handleSessionEvent(deps, h.session, value));
    const input: AgentInputQueuedMessage = {
      clientId: 'report', text: 'review requires changes', persistedContent: 'review requires changes',
      origin: { kind: 'orca', senderLabel: 'Reviewer', displayText: 'review requires changes' },
      autoReviewUserText: { kind: 'delegated-continuation' },
      model: 'fixture', effort: '', workingDir: '/unused', permissionMode: 'auto',
      createOpts: { agentKind: 'claude-code', model: 'fixture', workingDir: '/unused', orcaRole: 'lead' },
      chatMessage: { clientId: 'report', role: 'user', content: 'review requires changes', createdAt: new Date().toISOString() },
    };
    let cleaned = false;
    const offStatus = h.session.onStatusChange((status) => {
      if (status !== 'closed' || cleaned) return;
      cleaned = true;
      const runtimeSelfClose = h.session.wasClosedByRuntime();
      const preserveAutoResumeIntent = runtimeSelfClose && coordinator.hasUsageLimitRecovery(id);
      runSessionCloseCleanup(preserveAutoResumeIntent, {
        cleanupInteractions: () => {},
        preserveAutoResume: () => {},
        resetAutoResume: () => { usage.noteSessionClosed(id); },
        shouldPreserveInputBoundary: () => false,
        closeInputCoordinator: (options) => coordinator.onSessionClosed(id, { ...options, wakeQueuedInput: runtimeSelfClose }),
        cleanupRuntimeState: () => { liveSession = null; },
      });
    });
    try {
      const directSend = h.session.send('review requires changes', {
        onAccepted: () => {
          coordinator.rememberDirectLeadReport(h.session, h.session.getTurnGeneration(), input, coordinator.getInputAbortSignal(id));
        },
      });
      expect(await directSend).toEqual({ accepted: true });
      const identity = { sessionInstanceId: h.session.instanceId, sessionTurnGeneration: generation };
      pushed.push(
        event('tool_use', { toolUseId: 'tool', toolName: 'Edit', input: {} }, identity),
        event('tool_result_full', { toolUseId: 'tool', fullText: 'ok', isError: false }, identity),
        event('tool_result', { summary: 'done', toolUseIds: ['tool'] }, identity),
        event('error', { message: 'ACP quota reached', reason: 'acp-usage-limit', usageResetAt: resetAt, isTerminal: true }, identity),
      );
      wakeup.current?.();
      await vi.advanceTimersByTimeAsync(0);
      expect(coordinator.getProjection(id).usageLimitWait).toEqual({ resumeAt });
      await vi.advanceTimersByTimeAsync(300);
      expect(cleaned).toBe(true);
      expect(h.session.wasClosedByRuntime()).toBe(true);
      if (scenario === 'agent switch') Object.assign(row, { agentKind: 'claude-code', model: 'other-model' });
      else if (scenario === 'device switch') row.agentDeviceId = 'device-2';
      else row.status = 'archived';
      await vi.advanceTimersByTimeAsync(resumeAt - Date.now() + 300_000);
      expect(send).not.toHaveBeenCalled();
      expect(coordinator.getProjection(id).usageLimitWait).toBeNull();
    } finally {
      offStatus();
      wire();
      usage.dispose();
      coordinator.onSessionClosed(id);
      await h.dispose();
      vi.useRealTimers();
    }
  },
);

it('publishes a direct report terminal while the provider send is unresolved', async () => {
  const events = createAsyncQueue<AgentEvent>();
  const sendEntered = deferred();
  const finishSend = deferred();
  const h = harness({
    id: 'native', agentKind: 'claude-code', model: 'fixture',
    async send() { sendEntered.resolve(); await finishSend.promise; },
    isTurnRunning: () => false, setInteractionResolver() {},
    events: () => events, async close() { events.end(); },
  } as unknown as AgentSessionHandle, 'claude-code');
  const claim = vi.fn(() => true);
  const recover = vi.fn();
  const coordinator = new AgentInputCoordinator({
    closeSessionForRebuild: async () => {},
    sendToAgent: vi.fn(), steerToAgent: vi.fn(), abortSession: vi.fn(), createUserMessage: vi.fn(), touchUserSend: vi.fn(),
    emitProjection: vi.fn(), isTurnRunning: () => h.session.isTurnRunning(), hasPendingInteraction: () => false,
    getAgentKind: () => 'claude-code', getSdkSessionId: async () => 'native',
    getTurnSessionIdentity: () => h.session, getTurnGeneration: () => h.session.getTurnGeneration(),
    providerGroupSwitchCandidate: () => 'usage-limit', claimExternalAutomaticRecovery: claim, onUsageLimitedTurnError: recover,
  });
  const task = h.session.id;
  const deps = { ...h.dependencies, redactEventForRenderer: (value: AgentEvent) => value, agentInputCoordinatorHolder: coordinator };
  const wire = h.session.onEvent(value => handleSessionEvent(deps, h.session, value));
  const rawTerminal = deferred();
  const tap = h.session.onEvent(value => { if (value.type === 'done') rawTerminal.resolve(); });
  const input: AgentInputQueuedMessage = {
    clientId: 'report', text: 'worker report', persistedContent: 'worker report',
    model: 'fixture', effort: '', workingDir: '/unused', permissionMode: 'auto',
    createOpts: { agentKind: 'claude-code', model: 'fixture', workingDir: '/unused', orcaRole: 'lead' },
    chatMessage: { clientId: 'report', role: 'user', content: 'worker report', createdAt: '2026-12-04T00:00:00Z' },
  };
  const message = "You've hit your weekly limit";
  let confirm: (() => void) | undefined;
  const send = h.session.send('worker report', { onAccepted() {
    confirm = coordinator.rememberDirectLeadReport(h.session, h.session.getTurnGeneration(), input,
      coordinator.getInputAbortSignal(task)).confirm;
  } });
  try {
    await sendEntered.promise;
    events.push(event('error', { message, sdkError: 'rate_limit', isTerminal: true }, { source: 'claude-code' }));
    events.push(event('done', {}, { source: 'claude-code' }));
    await rawTerminal.promise;
    expect(h.deps.log.error).not.toHaveBeenCalled();
    expect(coordinator.getProjection(task)).toMatchObject({ error: message, recovery: null });
    expect(effects.fn('broadcast').mock.calls.filter(call => call[1]?.event?.type === 'error')).toHaveLength(1);
    expect(claim).not.toHaveBeenCalled();
    expect(recover).not.toHaveBeenCalled();
    finishSend.resolve();
    expect(await send).toEqual({ accepted: true });
    confirm?.();
    expect(claim).not.toHaveBeenCalled();
    expect(coordinator.getProjection(task)).toMatchObject({ error: message, recovery: null });
  } finally {
    finishSend.resolve();
    await send.catch(() => {});
    tap(); wire();
    coordinator.onSessionClosed(task);
    await h.dispose();
  }
});

describe('Codex generated images through the production event pipeline', () => {
  function pushableCodexSession(log: SessionEventDependencies['log']) {
    const pushed: Array<AgentEvent | null> = [];
    let wake: (() => void) | null = null;
    let running = false;
    const handle = {
      id: 'provider', agentKind: 'codex', model: 'test-model',
      send: vi.fn(async () => { running = true; }),
      close: vi.fn(async () => { pushed.push(null); wake?.(); }),
      isTurnRunning: () => running,
      setInteractionResolver: vi.fn(),
      async *events() {
        for (;;) {
          while (pushed.length === 0) await new Promise<void>((resolve) => { wake = resolve; });
          const next = pushed.shift()!;
          if (next === null) return;
          yield next;
        }
      },
    } as unknown as AgentSessionHandle;
    const session = new Session({ id: 'task', agentKind: 'codex', workDir: '/unused', handle,
      capabilities: {} as never, logger: log as never, turnStallMs: 0 });
    const queue = (...values: AgentEvent[]) => {
      for (const value of values) {
        if (value.type === 'done') running = false;
        pushed.push(value);
      }
      wake?.();
    };
    return { session, queue };
  }

  const image = event('image', { kind: 'generation', blockId: 'ig-1' });
  const stored = [
    event('tool_use', { toolUseId: 'codex-image-1', toolName: 'imagegen', input: {} }),
    event('tool_result_full', {
      toolUseId: 'codex-image-1',
      fullText: JSON.stringify({ ok: true, xdt_image_url: 'cindy-media://blobs/a.png' }),
      isError: false,
    }),
    event('tool_result', { toolUseIds: ['codex-image-1'], summary: 'stored' }),
  ];

  it('delivers the stored image to later listeners before done without persisting it again', async () => {
    const h = harness();
    const { session, queue } = pushableCodexSession(h.deps.log);
    h.deps.deliverCodexGeneratedImage.mockResolvedValue(stored);
    const offWire = session.onEvent((value) => handleSessionEvent(h.dependencies, session, value));
    const im: AgentEvent[] = [];
    const offIm = session.onEvent((value) => im.push(value));
    try {
      await session.send('draw the design');
      effects.fn('broadcast').mockClear();
      queue(image, event('done', {}));
      await vi.waitFor(() => expect(im.map((value) => value.type)).toContain('done'));

      expect(im.map((value) => value.type)).toEqual(['image', 'tool_use', 'tool_result_full', 'tool_result', 'done']);
      expect(im[2].data).toMatchObject({ fullText: expect.stringContaining('cindy-media://blobs/a.png') });
      expect(h.deps.deliverCodexGeneratedImage).toHaveBeenCalledExactlyOnceWith('task', expect.objectContaining({ type: 'image' }));
      expect(effects.fn('onToolUseEvent')).not.toHaveBeenCalled();
      expect(effects.fn('onToolResultFullEvent')).not.toHaveBeenCalled();
      expect(effects.fn('onToolResultEvent')).not.toHaveBeenCalled();
      const broadcastTypes = effects.fn('broadcast').mock.calls
        .map(([, payload]) => (payload as { event?: AgentEvent } | undefined)?.event?.type);
      expect(broadcastTypes).not.toContain('tool_use');
      expect(broadcastTypes).not.toContain('tool_result_full');
    } finally { offIm(); offWire(); await session.close(); await h.dispose(); }
  });

  it('neither delivers nor holds a quiet scheduled image', async () => {
    const h = harness();
    const { session, queue } = pushableCodexSession(h.deps.log);
    const close = beginQuietScheduledOutput('check', 'image-run');
    const origin = { kind: 'scheduler' as const, scheduleId: 'check', scheduleName: 'Check', runId: 'image-run' };
    const offWire = session.onEvent((value) => handleSessionEvent(h.dependencies, session, value));
    const seen: string[] = [];
    const offSeen = session.onEvent((value) => seen.push(value.type));
    try {
      await session.send('scheduled check', { origin });
      queue(image, event('done', {}));
      await vi.waitFor(() => expect(seen).toContain('done'));
      expect(seen).toEqual(['image', 'done']);
      expect(h.deps.deliverCodexGeneratedImage).not.toHaveBeenCalled();
    } finally { close(); offSeen(); offWire(); await session.close(); await h.dispose(); }
  });
});

describe('native memory receipt event wiring', () => {
  it.each(['foreground', 'failed', 'background', 'child', 'old-instance', 'old-generation'])
  ('keeps memory feedback scoped for %s events', async mode => {
    const h = harness();
    const publish = vi.fn();
    const receipt = { kind: 'memory' as const, key: 'user_tea.md', title: 'Tea', action: 'created' as const };
    const read = vi.fn(async (paths: readonly string[]) => paths.length ? [receipt] : []);
    const identity = learningTurnIdentity(h.session);
    botLearningTracker.markProjectTeammate(h.session.id, read);
    botLearningTracker.observe(h.session.id, identity, publish);
    const extra = mode === 'background' ? { turnScope: 'background' as const }
      : mode === 'child' ? { agentMeta: { parentUuid: 'child' } }
        : mode === 'old-instance' ? { sessionInstanceId: 'replaced' }
          : mode === 'old-generation' ? { sessionTurnGeneration: h.session.getTurnGeneration() - 1 } : {};
    try {
      h.emit({ type: 'tool_use', source: 'codex', ...extra,
        data: { toolUseId: 'write-memory', toolName: 'file_change',
          input: { changes: [{ path: '.cindy/memory/user_tea.md', kind: { type: 'add' } }] } } });
      h.emit({ type: 'tool_result_full', source: 'codex', ...extra,
        data: { toolUseId: 'write-memory', fullText: 'add memory', isError: mode === 'failed' } });
      botLearningTracker.seal(h.session.id, identity, 'reply');
      await read.mock.results[0].value;
      expect(read).toHaveBeenCalledWith(mode === 'foreground' ? ['.cindy/memory/user_tea.md'] : []);
      if (mode === 'foreground') expect(publish).toHaveBeenCalledWith('reply', [receipt]);
      else expect(publish).not.toHaveBeenCalled();
    } finally {
      botLearningTracker.markProjectTeammate(h.session.id);
      await h.session.close();
    }
  });
});

describe('claude turn model mismatch detection', () => {
  it('does not false-positive when live session.model runtime override matches actual modelUsage', async () => {
    const h = harness();
    effects.fn('getSessionProvider').mockReturnValue('anthropic');
    effects.fn('consumeLastAssistantPersistId').mockReturnValue('assistant-row');
    Object.defineProperty(h.session, 'model', { value: 'claude-opus-5-5' });
    h.deps.readSessionModelForUsage = vi.fn(async () => 'claude-fable-5-2');

    h.emit(event('status', { isRunning: true }, { source: 'claude-code' }));
    h.emit(event('done', {
      total_cost_usd: 0,
      modelUsageCumulativeStartsAtZero: true,
      modelUsage: {
        'claude-opus-5-5': { inputTokens: 100, outputTokens: 800, costUSD: 0 },
      },
    }, { source: 'claude-code' }));
    await microtasks();

    expect(effects.fn('recordModelMismatchOnMessage')).not.toHaveBeenCalled();
  });

  it.each([
    {
      scenario: 'anthropic subscription names Anthropic instead of local alias',
      providerId: 'claude-sub-work',
      providers: [{ id: 'claude-sub-work', name: 'Work Account', auth: { method: 'oauth', native: 'claude' }, access: { kind: 'subscription' } }],
      expectedProviderName: 'Anthropic',
    },
    {
      scenario: 'third-party provider names the provider',
      providerId: 'openrouter',
      providers: [{ id: 'openrouter', name: 'OpenRouter', auth: { method: 'api_key' }, access: { kind: 'api' } }],
      expectedProviderName: 'OpenRouter',
    },
    {
      scenario: 'xd gateway omits providerName for generic fallback copy',
      providerId: 'xd',
      providers: [{ id: 'xd', name: 'Cindy AI', auth: { method: 'api_key' }, access: { kind: 'managed' } }],
      expectedProviderName: undefined,
    },
  ])('records mismatch with expected provider attribution ($scenario)', async ({
    providerId,
    providers,
    expectedProviderName,
  }) => {
    const h = harness();
    effects.fn('getSessionProvider').mockReturnValue(providerId);
    effects.fn('consumeLastAssistantPersistId').mockReturnValue('assistant-row');
    Object.defineProperty(h.session, 'model', { value: 'claude-fable-5-2' });
    h.deps.readSessionModelForUsage = vi.fn(async () => 'claude-fable-5-2');
    effects.fn('getActiveCatalog').mockReturnValue({ providers });

    h.emit(event('status', { isRunning: true }, { source: 'claude-code' }));
    h.emit(event('done', {
      total_cost_usd: 0,
      modelUsageCumulativeStartsAtZero: true,
      modelUsage: {
        'claude-opus-4-8': { inputTokens: 100, outputTokens: 800, costUSD: 0 },
      },
    }, { source: 'claude-code' }));
    await microtasks();

    expect(effects.fn('recordModelMismatchOnMessage')).toHaveBeenCalledExactlyOnceWith({
      sessionId: 'task',
      clientId: 'assistant-row',
      mismatch: {
        selected: 'claude-fable-5-2',
        actual: 'claude-opus-4-8',
        ...(expectedProviderName ? { providerName: expectedProviderName } : {}),
      },
    });
  });

  it('stores a user message reported by the engine without sending it as an agent event', () => {
    const h = harness(undefined, 'acp');
    const data = { text: 'remote question', receivedAt: 1, sourcePlugin: { pluginId: 'sample-plugin' } };

    h.emit(event('user_message', data, { source: undefined }));

    expect(effects.fn('onEngineUserMessage')).toHaveBeenCalledExactlyOnceWith('task', data);
    expect(h.deps.broadcastToAllWindows).not.toHaveBeenCalled();
  });

  it('forwards ACP persistedOnly input patches to observePluginEngineEvent without re-broadcasting tool_use', () => {
    const h = harness(undefined, 'acp');
    effects.fn('getSessionDbAgentKind').mockReturnValue('acp');
    const patch = event('tool_use', {
      toolUseId: 'dev',
      toolName: 'run_command',
      acpInputPatch: true,
      input: { CommandLine: 'pnpm dev', IsDaemon: true },
    }, { source: undefined });

    h.emit(patch);

    expect(effects.fn('observePluginEngineEvent')).toHaveBeenCalledExactlyOnceWith(
      'task',
      expect.objectContaining({ type: 'tool_use', data: expect.objectContaining({ toolUseId: 'dev', acpInputPatch: true }) }),
    );
    expect(h.deps.broadcastToAllWindows).not.toHaveBeenCalled();
  });
});

describe('fallback turn-start git snapshots', () => {
  it('does not start a fallback snapshot when the turn already has one pending', async () => {
    const h = harness();
    try {
      h.deps.gitSnapshotCoordinator.hasPendingTurnStart.mockReturnValueOnce(true);

      h.emit(event('status', { isRunning: true }, { source: 'claude-code' }));
      await microtasks();

      expect(h.deps.gitSnapshotCoordinator.hasPendingTurnStart).toHaveBeenCalledWith('task');
      expect(effects.fn('git-start')).not.toHaveBeenCalled();
    } finally {
      await h.dispose();
    }
  });

  it('catches rejection from fallback onTurnStart without unhandledRejection', async () => {
    const h = harness();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      effects.fn('git-start').mockRejectedValueOnce(new Error('Snapshot cancelled'));
      h.emit(event('status', { isRunning: true }, { source: 'claude-code' }));
      await microtasks();
      expect(effects.fn('git-start')).toHaveBeenCalledWith('task');
      expect(h.deps.log.debug).toHaveBeenCalledWith(
        'fallback git snapshot turn-start failed or cancelled',
        expect.objectContaining({ sessionId: 'task', error: 'Snapshot cancelled' }),
      );
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await h.dispose();
    }
  });
});

it('reports only a top-level product safety refusal to the teammate receipt handler', async () => {
  const h = harness(undefined, 'acp');
  const notify = vi.fn(async () => {});
  Object.assign(h.dependencies, { onTeammateTaskRefused: notify });
  const data = { reason: 'provider-safety-refusal', message: 'Synthetic stop', isTerminal: true };
  try {
    h.emit(event('error', { ...data, reason: 'turn-failed' }));
    h.emit(event('error', { ...data, isTerminal: false }));
    h.emit(event('error', data, { turnScope: 'background' }));
    expect(notify).not.toHaveBeenCalled();
    h.emit(event('error', data));
    expect(notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({sessionId:'task', instanceId:h.session.instanceId}));
  } finally { await h.dispose(); }
});

it('captures childTaskFailure once for terminal model/quota failures, skips paired done tails, and suppresses false reports when retry succeeds', async () => {
  const h = harness(undefined, 'claude-code');
  const gate = createDeferredProductTurnFailureGate();
  const failedTails = new Map<string, number>();
  Object.assign(h.dependencies, {
    autoResumeBookkeeping: {
      ...h.deps.autoResumeBookkeeping,
      noteFailedTurnCompletionTail: (id: string, gen: number) => {
        failedTails.set(id, gen);
      },
      consumeFailedTurnCompletionTail: (id: string, gen?: number) => {
        if (gen === undefined || failedTails.get(id) !== gen) return false;
        failedTails.delete(id);
        return true;
      },
    },
    deferUnsuccessfulProductTurn: (owner: Parameters<typeof gate.defer>[0]) => gate.defer(owner),
  });
  try {
    h.emit(event('error', { reason: 'provider_quota_limit', message: 'Quota exhausted', isTerminal: true }, { sessionTurnGeneration: 1 }));
    h.emit(event('done', { is_error: true, result: 'Quota exhausted' }, { sessionTurnGeneration: 1 }));
    expect(h.deps.onUnsuccessfulProductTurn).toHaveBeenCalledTimes(1);
    expect(h.deps.onUnsuccessfulProductTurn).toHaveBeenCalledWith(
      'task',
      expect.objectContaining({
        sessionId: 'task',
        childTaskFailure: { kind: 'quota-exceeded' },
      }),
    );

    h.deps.onUnsuccessfulProductTurn.mockClear();
    h.deps.onSuccessfulProductTurn.mockClear();
    h.emit(event('done', { raw: { id: 't2', status: 'failed' }, error: { message: 'model_not_found' } }, { source: 'codex', sessionTurnGeneration: 2 }));
    expect(h.deps.onSuccessfulProductTurn).not.toHaveBeenCalled();
    expect(h.deps.onUnsuccessfulProductTurn).toHaveBeenCalledTimes(1);
    expect(h.deps.onUnsuccessfulProductTurn).toHaveBeenCalledWith(
      'task',
      expect.objectContaining({
        sessionId: 'task',
        childTaskFailure: { kind: 'model-unavailable' },
      }),
    );

    h.deps.onUnsuccessfulProductTurn.mockClear();
    h.deps.onSuccessfulProductTurn.mockClear();
    h.deps.agentInputCoordinatorHolder.isAutoResumePending.mockReturnValue(true);
    h.emit(event('error', { sdkError: 'model_not_found', message: 'Model unavailable', isTerminal: true }, { sessionTurnGeneration: 3 }));
    expect(h.deps.onUnsuccessfulProductTurn).not.toHaveBeenCalled();
    expect(gate.pending('task')).toEqual(
      expect.objectContaining({ childTaskFailure: { kind: 'model-unavailable' } }),
    );
    h.deps.agentInputCoordinatorHolder.isAutoResumePending.mockReturnValue(false);
    h.emit(event('done', { result: 'Recovered after retry' }, { sessionTurnGeneration: 4 }));
    expect(h.deps.onSuccessfulProductTurn).toHaveBeenCalledTimes(1);
    expect(h.deps.onUnsuccessfulProductTurn).not.toHaveBeenCalled();
  } finally {
    await h.dispose();
  }
});

it('preserves childTaskFailure and originalExecution across deferred recovery failure and rebind', async () => {
  const h = harness(undefined, 'claude-code');
  const gate = createDeferredProductTurnFailureGate();
  Object.assign(h.dependencies, {
    deferUnsuccessfulProductTurn: (owner: Parameters<typeof gate.defer>[0]) => gate.defer(owner),
  });
  const replacement = {
    ...h.session,
    instanceId: 'replacement-instance',
    getTurnGeneration: () => 0,
  } as unknown as Session;
  try {
    h.deps.agentInputCoordinatorHolder.isAutoResumePending.mockReturnValue(true);
    h.emit(event('error', { reason: 'provider_quota_limit', message: 'Quota exhausted', isTerminal: true }, { sessionTurnGeneration: 1 }));
    expect(h.deps.onUnsuccessfulProductTurn).not.toHaveBeenCalled();
    gate.rebindSession('task', replacement);
    const settledOwners: unknown[] = [];
    expect(
      gate.settle('task', (owner) => owner.session === replacement, (owner) => {
        settledOwners.push(owner);
      }),
    ).toBe(true);
    expect(settledOwners).toHaveLength(1);
    expect(settledOwners[0]).toMatchObject({
      session: replacement,
      childTaskFailure: { kind: 'quota-exceeded' },
      originalExecution: { instanceId: h.session.instanceId, generation: 1 },
    });
  } finally {
    await h.dispose();
  }
});

describe('auto-resume turn-ended marker hold', () => {
  it.each(['abandon', 'pause', 'idle then abandon', 'close then abandon'] as const)(
    'settles a silent continuation in SQLite after %s', async (boundary) => {
      const fixture = harness(undefined, 'claude-code');
      const { session } = fixture;
      const id = session.id;
      const sqlite = new Database(':memory:');
      sqlite.exec(
        'CREATE TABLE sessions (id TEXT PRIMARY KEY, active_turn_started_at INTEGER, last_turn_ended_at INTEGER, last_turn_inbox_policy TEXT);' +
        "INSERT INTO sessions (id) VALUES ('task');",
      );
      const readTiming = sqlite.prepare('SELECT active_turn_started_at AS started, last_turn_ended_at AS ended FROM sessions');
      const db = { drizzle: drizzle(sqlite) } as unknown as DbClient;
      effects.fn('getDbClient').mockReturnValue(db);
      const barrier = Promise.withResolvers<void>();
      const endAfterDrain = (sessionId: string, terminal: Parameters<typeof activeTurnMarkers.markSessionTurnEndedAfterBarrier>[2]) =>
        activeTurnMarkers.markSessionTurnEndedAfterBarrier(sessionId, barrier.promise, terminal);
      const holds = createAutoResumeTurnEnd({
        getCoordinator: () => coordinator,
        hasPendingProviderGroupContinuation: () => false,
        markTurnEndedAfterPersistDrain: endAfterDrain,
        recordClosedTurnEnd: vi.fn(),
      });
      const coordinator: AgentInputCoordinator = new AgentInputCoordinator({
        closeSessionForRebuild: async () => {},
        sendToAgent: vi.fn(), steerToAgent: vi.fn(), abortSession: vi.fn(), createUserMessage: vi.fn(), touchUserSend: vi.fn(),
        emitProjection: ({ sessionId }) => holds.reconcileHeldTurnEndForAutoResume(sessionId),
        isTurnRunning: () => false, hasPendingInteraction: () => false,
        getAgentKind: () => 'claude-code', getSdkSessionId: async () => 'provider',
        getTurnSessionIdentity: () => session, getTurnGeneration: () => session.getTurnGeneration(),
        isResumableTurnErrorCandidate: ({ sdkError }) => sdkError === 'server_error',
        onResumableTurnError: () => ({ attempt: 1, maxAttempts: 2, sessionTotal: 1 }),
      });
      Object.assign(fixture.dependencies, holds, {
        agentInputCoordinatorHolder: coordinator,
        markTurnEndedAfterPersistDrain: endAfterDrain,
      });
      const lifecycle = createSessionBindingLifecycle<Session, boolean>({
        log: fixture.deps.log, restoreInteractionListener: vi.fn(), beforeReplace: vi.fn(),
        onBind: vi.fn(), broadcastStatus: vi.fn(), beforeCloseTeardown: vi.fn(),
        captureCloseContext: (closing) => coordinator.isAutoResumePending(closing.id),
        cleanupClosedSession: (closing, preserveAutoResumeIntent) =>
          coordinator.onSessionClosed(closing.id, { preserveAutoResumeIntent }),
        finalizeClosedSession: holds.finalizeClosedTurnEnd,
      });
      if (boundary === 'close then abandon') lifecycle.attachStatusListener(lifecycle.beginBinding(session)!);
      const source = 'claude-code';
      const productStarted = 1_000;
      const productEnded = 2_000;
      const continuationStarted = 3_000;
      const recoveryEnded = 4_000;
      try {
        vi.setSystemTime(productStarted);
        await activeTurnMarkers.markSessionTurnStartedDurable(id);
        vi.setSystemTime(productEnded);
        activeTurnMarkers.markSessionTurnEnded(id);
        await activeTurnMarkers.drainSessionActiveTurnWrites(id);
        vi.setSystemTime(continuationStarted);
        await session.send('continue');
        const identity = { sessionInstanceId: session.instanceId, sessionTurnGeneration: session.getTurnGeneration() };
        const warn = vi.fn();
        await activeTurnMarkers.markSessionSilentContinuationStarted(
          id, identity.sessionInstanceId, identity.sessionTurnGeneration, () => db, () => true, warn,
        );
        expect(warn).not.toHaveBeenCalled();
        const item: AgentInputQueuedMessage = {
          clientId: 'continuation', text: 'continue', persistedContent: 'continue', model: 'fixture', effort: '',
          workingDir: '/unused', permissionMode: 'auto', createOpts: { agentKind: source, model: 'fixture', workingDir: '/unused' },
          chatMessage: { clientId: 'continuation', role: 'user', content: 'continue', createdAt: new Date().toISOString() },
        };
        coordinator.rememberDirectSessionInput(session, identity.sessionTurnGeneration, item,
          coordinator.getInputAbortSignal(id), { permissionMode: 'auto', planMode: false }, { allowTrustedHostDirect: true });
        const failure = { message: 'provider unavailable', sdkError: 'server_error', isTerminal: true };
        if (boundary === 'idle then abandon' || boundary === 'close then abandon') {
          coordinator.onTurnEvent(id, 'error', failure.message, failure, identity);
        } else {
          fixture.emit(event('error', failure, { source, ...identity }));
        }
        expect(coordinator.isAutoResumePending(id)).toBe(true);
        if (boundary === 'pause') fixture.emit(event('status', { isRunning: false }, { source }));
        if (boundary === 'idle then abandon') fixture.emit(event('status', { isRunning: false }, { source, ...identity }));
        if (boundary === 'close then abandon') {
          await session.close();
          expect(lifecycle.getSession(id)).toBeUndefined();
        }
        await activeTurnMarkers.drainSessionActiveTurnWrites(id);
        expect(readTiming.get()).toEqual({ started: continuationStarted, ended: productEnded });

        vi.setSystemTime(recoveryEnded);
        if (boundary === 'pause') coordinator.setExecutionPaused(id, true);
        else coordinator.abandonAutoResume(id, failure.message, 1);
        expect(readTiming.get()).toEqual({ started: continuationStarted, ended: productEnded });
        barrier.resolve();
        await Promise.resolve();
        await activeTurnMarkers.drainSessionActiveTurnWrites(id);
        expect(readTiming.get()).toEqual({ started: continuationStarted, ended: recoveryEnded });
      } finally {
        barrier.resolve();
        await activeTurnMarkers.drainSessionActiveTurnWrites(id);
        await fixture.dispose();
        activeTurnMarkers._resetSessionActiveTurnStateForTests();
        sqlite.close();
      }
    },
  );

  it.each(['pending', 'deferred'] as const)(
    'holds last_turn_ended_at across suppressed error, idle status, and paired done while auto-resume is %s',
    async (mode) => {
      const h = harness(undefined, 'acp');
      try {
        h.emit(event('status', { isRunning: true }));
        expect(effects.fn('clear-turn-end-hold')).toHaveBeenCalledWith('task');
        effects.fn('clear-turn-end-hold').mockClear();
        effects.fn('turn-drain').mockClear();
        effects.fn('hold-turn-end').mockClear();

        if (mode === 'pending') h.deps.agentInputCoordinatorHolder.isAutoResumePending.mockReturnValue(true);
        else h.deps.agentInputCoordinatorHolder.isAutoResumeDeferred.mockReturnValue(true);

        h.emit(event('error', { message: 'plugin process exited', reason: 'process_exited' }));
        h.emit(event('status', { isRunning: false }));
        h.emit(event('done', {}));

        expect(effects.fn('turn-drain')).not.toHaveBeenCalled();
        expect(effects.fn('hold-turn-end')).toHaveBeenCalledTimes(3);
        expect(effects.fn('hold-turn-end')).toHaveBeenCalledWith('task', expect.objectContaining({ type: 'error' }));
      } finally {
        await h.dispose();
      }
    },
  );

  it('does not hold last_turn_ended_at when execution is already paused', async () => {
    const h = harness(undefined, 'acp');
    try {
      h.emit(event('status', { isRunning: true }));
      effects.fn('turn-drain').mockClear();
      effects.fn('hold-turn-end').mockClear();

      h.deps.agentInputCoordinatorHolder.isAutoResumePending.mockReturnValue(true);
      h.deps.agentInputCoordinatorHolder.isExecutionPaused.mockReturnValue(true);

      h.emit(event('error', { message: 'plugin process exited', reason: 'process_exited' }));
      h.emit(event('status', { isRunning: false }));

      expect(effects.fn('turn-drain')).toHaveBeenCalledTimes(2);
      expect(effects.fn('hold-turn-end')).not.toHaveBeenCalled();
    } finally {
      await h.dispose();
    }
  });

  it('uses hasPendingInMemoryAutoResumeRecovery to hold late paired done and idle status after pending transitions to queued or provider-group hold', async () => {
    const h = harness(undefined, 'acp');
    Object.assign(h.dependencies, {
      hasPendingInMemoryAutoResumeRecovery: vi.fn(() => true),
    });
    try {
      h.emit(event('status', { isRunning: true }));
      effects.fn('turn-drain').mockClear();
      effects.fn('hold-turn-end').mockClear();

      h.deps.agentInputCoordinatorHolder.isAutoResumePending.mockReturnValue(false);
      h.deps.agentInputCoordinatorHolder.isAutoResumeDeferred.mockReturnValue(false);

      h.emit(event('status', { isRunning: false }));
      h.emit(event('done', {}));

      expect(effects.fn('turn-drain')).not.toHaveBeenCalled();
      expect(effects.fn('hold-turn-end')).toHaveBeenCalledTimes(2);
    } finally {
      await h.dispose();
    }
  });

  it('still marks turn ended for normal errors, done, and silent-stop continuations without auto-resume hold', async () => {
    const h = harness(undefined, 'claude-code');
    try {
      h.emit(event('status', { isRunning: true }));
      h.emit(event('done', { silentStop: true }));
      expect(effects.fn('turn-drain')).toHaveBeenCalledTimes(1);
      expect(effects.fn('hold-turn-end')).not.toHaveBeenCalled();

      effects.fn('turn-drain').mockClear();
      h.emit(event('status', { isRunning: true }));
      h.emit(event('error', { message: 'hard failure', reason: 'sdk_crash' }));
      expect(effects.fn('turn-drain')).toHaveBeenCalledTimes(1);
      expect(effects.fn('hold-turn-end')).not.toHaveBeenCalled();
    } finally {
      await h.dispose();
    }
  });

  it('captures active turn delivered inputs before prepareSessionEvent clears activeTurn on done, error, and stale late terminal events', async () => {
    const h = harness(undefined, 'claude-code');
    const sid = h.session.id;
    let running = false;
    let generation = 1;
    let sentTurns = 0;
    const runtimeIdentity = { id: sid, instanceId: h.session.instanceId };
    const coordinator = new AgentInputCoordinator({
      emitProjection: () => {},
      getSdkSessionId: async () => `sdk-${sid}`,
      getAgentKind: () => 'claude-code',
      closeSessionForRebuild: async () => {},
      isTurnRunning: () => running,
      hasPendingInteraction: () => false,
      getTurnGeneration: () => generation,
      getTurnSessionIdentity: () => runtimeIdentity,
      supportsSameTurnSteer: () => true,
      isOrcaPeerCollabEnabled: () => true,
      sendToAgent: async (_sessionId, _message, _createOpts, sendOpts) => {
        sendOpts.onVendorTurnReserved?.(generation);
        await sendOpts.persistUserMessage?.onPersisted?.();
        running = true;
        sentTurns += 1;
        return { kind: 'session-dispatch', source: 'pipeline-test', dispatched: true };
      },
      steerToAgent: async () => {},
      abortSession: async () => { running = false; },
      createUserMessage: async (_sessionId, row) => ({ id: `msg-${row.clientId}` }) as never,
      touchUserSend: async () => {},
    });
    const capturedCalls: Array<{
      delivered: ReturnType<AgentInputCoordinator['getActiveTurnDeliveredInputs']> | undefined;
      vendorTurnGeneration?: number;
    }> = [];
    Object.assign(h.dependencies, {
      agentInputCoordinatorHolder: coordinator,
      orcaTeamServiceForEvents: {
        ...h.dependencies.orcaTeamServiceForEvents,
        captureWorkerTerminalTurn: (_sessionId: string, opts?: {
          deliveredTurn?: ReturnType<AgentInputCoordinator['getActiveTurnDeliveredInputs']>;
          vendorTurnGeneration?: number;
        }) => {
          capturedCalls.push({
            delivered: opts?.deliveredTurn,
            vendorTurnGeneration: opts?.vendorTurnGeneration,
          });
          return {
            sessionId: _sessionId,
            manualInterrupt: null,
            autoBridgeIdentity: null,
            deliveredTurn: opts?.deliveredTurn ?? null,
          };
        },
      },
    });

    const waitUntil = async (check: () => boolean) => {
      for (let i = 0; i < 64 && !check(); i += 1) {
        await vi.advanceTimersByTimeAsync(0);
      }
      if (!check()) throw new Error('timed out waiting for coordinator turn');
    };

    try {
      coordinator.enqueue(sid, {
        clientId: 'peer-q1',
        text: '[From Orca Peer PeerA (message_id: peer-q1)]\nquestion 1',
        persistedContent: JSON.stringify({ orcaSource: 'worker', content: 'question 1' }),
        model: 'claude-sonnet-4-6',
        effort: 'medium',
        permissionMode: 'default',
        workingDir: '/tmp',
        chatMessage: { clientId: 'peer-q1', role: 'user', content: 'question 1' },
        createOpts: { agentKind: 'claude-code', model: 'claude-sonnet-4-6', workingDir: '/tmp', permissionMode: 'default', orcaRole: 'worker' },
        origin: { kind: 'orca', senderLabel: 'PeerA', senderSessionId: 'peer-a', displayText: 'question 1' },
        orcaPeerDelivery: { peerRole: 'peer', messageKind: 'request', expectsReply: true },
      });
      await waitUntil(() => sentTurns === 1);
      await coordinator.steerControlInputWithOutcome(
        sid,
        {
          item: {
            clientId: 'user-steer-1',
            text: 'user steer',
            persistedContent: 'user steer',
            model: 'claude-sonnet-4-6',
            effort: 'medium',
            permissionMode: 'default',
            workingDir: '/tmp',
            chatMessage: { clientId: 'user-steer-1', role: 'user', content: 'user steer' },
            createOpts: { agentKind: 'claude-code', model: 'claude-sonnet-4-6', workingDir: '/tmp', permissionMode: 'default', orcaRole: 'worker' },
          },
        },
        { session: runtimeIdentity, turnGeneration: 1 },
      );

      running = false;
      h.emit({
        ...event('done', { result: 'ok' }),
        sessionTurnGeneration: 1,
        sessionInstanceId: h.session.instanceId,
      });
      expect(coordinator.getActiveTurnDeliveredInputs(sid)).toBeNull();
      expect(capturedCalls[0]?.delivered?.inputs.map((i) => i.clientId)).toEqual(['peer-q1', 'user-steer-1']);
      expect(capturedCalls[0]?.delivered?.provenanceComplete).toBe(true);

      generation = 2;
      coordinator.enqueue(sid, {
        clientId: 'peer-q2',
        text: '[From Orca Peer PeerA (message_id: peer-q2)]\nquestion 2',
        persistedContent: JSON.stringify({ orcaSource: 'worker', content: 'question 2' }),
        model: 'claude-sonnet-4-6',
        effort: 'medium',
        permissionMode: 'default',
        workingDir: '/tmp',
        chatMessage: { clientId: 'peer-q2', role: 'user', content: 'question 2' },
        createOpts: { agentKind: 'claude-code', model: 'claude-sonnet-4-6', workingDir: '/tmp', permissionMode: 'default', orcaRole: 'worker' },
        origin: { kind: 'orca', senderLabel: 'PeerA', senderSessionId: 'peer-a', displayText: 'question 2' },
        orcaPeerDelivery: { peerRole: 'peer', messageKind: 'request', expectsReply: true },
      });
      await waitUntil(() => sentTurns === 2);

      h.emit({
        ...event('done', { result: 'stale-turn-1' }),
        sessionTurnGeneration: 1,
        sessionInstanceId: h.session.instanceId,
      });
      expect(capturedCalls[1]?.delivered).toBeNull();
      expect(
        coordinator.getActiveTurnDeliveredInputs(sid, { vendorTurnGeneration: 2 })?.inputs.map((i) => i.clientId),
      ).toEqual(['peer-q2']);

      running = false;
      h.emit({
        ...event('error', { message: 'fatal runtime crash', reason: 'sdk_crash' }),
        sessionTurnGeneration: 2,
        sessionInstanceId: h.session.instanceId,
      });
      expect(capturedCalls[2]?.delivered?.inputs.map((i) => i.clientId)).toEqual(['peer-q2']);
    } finally {
      await h.dispose();
    }
  });
});

describe('queued turns whose terminal arrives late', () => {
  function compileReconcile(scope: Record<string, unknown>) {
    const source = readFileSync(resolve(__dirname, '..', 'register.ts'), 'utf8').replace(/\r\n?/g, '\n');
    const start = source.indexOf('  const sealLostTerminalPersistState = ');
    const reconcile = source.indexOf('  const reconcileSessionTurnIdle = ', start);
    const end = source.indexOf('\n  };\n', reconcile);
    if (start < 0 || reconcile < start || end < reconcile) throw new Error('reconcileSessionTurnIdle not found');
    const code = transpileModule(source.slice(start, end + 6), {
      compilerOptions: { target: ScriptTarget.ES2022 },
    }).outputText;
    return new Function(...Object.keys(scope), `${code}; return reconcileSessionTurnIdle;`)(
      ...Object.values(scope),
    ) as (task: string, reason: string) => boolean;
  }

  function message(clientId: string): AgentInputQueuedMessage {
    return {
      clientId, text: clientId, persistedContent: clientId,
      model: 'fixture', effort: '', workingDir: '/unused', permissionMode: 'auto',
      createOpts: { agentKind: 'codex', model: 'fixture', workingDir: '/unused' },
      chatMessage: { clientId, role: 'user', content: clientId, createdAt: '2026-12-27T00:00:00Z' },
    };
  }

  async function firstTurnAwaitingTerminal(turnStallMs = 0) {
    const events = createAsyncQueue<AgentEvent>();
    let running = false;
    const providerSend = vi.fn(async () => { running = true; });
    const h = harness({
      id: 'native', agentKind: 'codex', model: 'fixture',
      send: providerSend, isTurnRunning: () => running,
      setInteractionResolver() {}, events: () => events, async close() { events.end(); },
    } as unknown as AgentSessionHandle, 'codex', turnStallMs);
    const id = h.session.id;

    const meta = new Map<string, Record<string, unknown>>();
    const boundaries: Array<[string, unknown]> = [];
    const persistence = createMessagePersistence({
      assistantSamplingSettlements: { put: vi.fn(), list: () => [], acknowledge: vi.fn() },
      broadcastTap: { captureDataOwnerBroadcastScope: () => null, isDataOwnerBroadcastScopeCurrent: () => true },
      commitMessageMediaRefs: vi.fn(async () => {}),
      broadcastMessageRow: vi.fn(), broadcastMessageDeleted: vi.fn(),
      discardPersistedAssistantMessage: vi.fn(async () => true),
      broadcastMessageAgentMetaUpdate: vi.fn(async () => true),
      createDbMessage: vi.fn(async (_id: string, row: { clientId: string; agentMeta?: object | null }) => {
        meta.set(row.clientId, { ...row.agentMeta });
        return row;
      }),
      findVisibleToolUseMessageByAliases: vi.fn(async () => null),
      patchMessageAgentMetaWithResult: vi.fn(async (_id: string, clientId: string, patch: Record<string, unknown>) => {
        if ('turnCompleted' in patch) boundaries.push([clientId, patch.turnCompleted]);
        meta.set(clientId, { ...meta.get(clientId), ...patch });
        return true;
      }),
      updateDbMessageContent: vi.fn(async () => true),
      materializeToolProcessMedia: vi.fn(async () => []),
      onErrorPersisted: vi.fn(),
    } as unknown as MessagePersistencePorts);
    for (const name of [
      'consumeLastAssistantPersistId', 'consumeLastTopLevelAssistantPersistId', 'flushAssistantBlock',
      'flushOrphanToolResults', 'markAssistantTurnCompleted', 'markAssistantTurnFailed',
      'isSuccessfulCodexDoneEventData', 'resetTurnPersistState', 'noteTurnStarted', 'drainPersistQueue',
      'onAssistantTextEvent',
    ] as const) effects.fn(name).mockImplementation(persistence[name] as never);
    const noop = () => {};
    const reconcile = vi.fn(compileReconcile({
      ...Object.fromEntries([
        'sealAssistantBlockForLateFinal', 'consumeLastAssistantPersistId', 'consumeLastTopLevelAssistantPersistId',
        'flushOrphanToolResults', 'markAssistantTurnFailed', 'clearCodexPlanRowsForSession', 'resetTurnPersistState',
      ].map(name => [name, persistence[name as keyof typeof persistence]])),
      pendingFailedTurnAssistantPersistId: h.deps.pendingFailedTurnAssistantPersistId,
      lookupStableSessionForTurnBoundary: () => ({ status: 'found', session: h.session }),
      hasPendingAgentInteractionForSession: () => false,
      log: h.deps.log,
      sessionTurnActivityTracker: h.activity,
      sessionListActivityTracker: h.deps.sessionListActivityTracker,
      turnNotificationRegistry: { clearSession: noop },
      getAgentIslandService: () => null,
      sessionTurnLeaseTracker: { markTurnEnded: noop },
      notifyGoalIdleAfterTurnSettled: noop, clearHeldTurnEndForAutoResume: noop,
      markTurnEndedAfterPersistDrain: noop, noteClaudeSessionTurnState: noop,
      settlePendingCredentialSwitch: noop, settlePendingSessionRuntimeControlHolder: null,
      deferredCodexRestartHolder: null, gatewayCodexRestartHolder: null,
      agentInputCoordinatorHolder: { onExternalTurnSettled: (task: string) => coordinator.onExternalTurnSettled(task) },
      refreshRemoteCodexMcpOnTurnSettledHolder: null, attemptBotCompactRuntimeRefresh: noop,
    }));

    const sent: string[] = [];
    const coordinator: AgentInputCoordinator = new AgentInputCoordinator({
      closeSessionForRebuild: async () => {},
      sendToAgent: async (_id, value, _createOpts, opts) => {
        sent.push(String((value as { content: unknown }).content));
        await h.session.send(value as never, { onTurnReserved: opts.onVendorTurnReserved });
        await opts.persistUserMessage?.onPersisted?.();
        return { kind: 'session-dispatch', source: 'codex', dispatched: true };
      },
      steerToAgent: vi.fn(async () => {}), abortSession: vi.fn(async () => {}), createUserMessage: vi.fn(), touchUserSend: vi.fn(async () => {}),
      emitProjection: vi.fn(), hasPendingInteraction: () => false,
      isTurnRunning: task => isSessionTurnDispatchBoundaryBusy(h.activity, task, h.session),
      isLiveTurnRunning: () => h.session.isTurnRunning(),
      isLiveSessionPresent: () => true,
      getAgentKind: () => 'codex', getSdkSessionId: async () => 'native',
      getTurnSessionIdentity: () => h.session, getTurnGeneration: () => h.session.getTurnGeneration(),
      getObservedCurrentTurnTerminal: () => h.session.getObservedCurrentTurnTerminal(),
      reconcileTurnIdle: task => reconcile(task, 'authoritative-idle'),
    });
    const deps = {
      ...h.dependencies,
      redactEventForRenderer: (value: AgentEvent) => value,
      isFencedStaleSessionTerminal: (task: string, value: AgentEvent) => coordinator.isFencedStaleTerminal(task, value),
      agentInputCoordinatorHolder: coordinator,
    } as unknown as SessionEventDependencies;
    const unwire = h.session.onEvent(value => handleSessionEvent(deps, h.session, value));

    coordinator.enqueue(id, message('first'));
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual(['first']);
    const settle = async (ms: number) => {
      await vi.advanceTimersByTimeAsync(ms);
      await persistence.drainPersistQueue();
    };
    const replyAndGoIdle = async (reply: string) => {
      events.push(event('status', { isRunning: true }));
      events.push(event('text', { agentMessageId: reply, text: reply, isFinal: true, isFullText: true }));
      await settle(0);
      running = false;
      expect(h.session.getObservedCurrentTurnTerminal()).toEqual({ kind: 'none' });
    };
    await replyAndGoIdle('first-reply');
    return {
      sent, reconcile, settle, replyAndGoIdle,
      projection: () => coordinator.getProjection(id),
      boundaries: () => boundaries.map(([, completed]) => completed),
      enqueue: async (clientId: string) => { coordinator.enqueue(id, message(clientId)); await settle(0); },
      finish: async (sessionTurnGeneration: number) => {
        events.push(event('done', { raw: { status: 'completed' } }, {
          sessionInstanceId: h.session.instanceId, sessionTurnGeneration,
        }));
        await settle(0);
      },
      dispose: async () => { unwire(); coordinator.onSessionClosed(id); await h.dispose(); },
    };
  }

  it('keeps the second reply completed and sends the third message once after it ends', async () => {
    const t = await firstTurnAwaitingTerminal();
    try {
      await t.enqueue('second');
      await t.finish(1);
      await t.enqueue('third');
      expect(t.sent).toEqual(['first', 'second']);
      await t.replyAndGoIdle('second-reply');
      await t.settle(4_000);
      expect(t.reconcile).not.toHaveBeenCalled();
      expect(t.sent).toEqual(['first', 'second']);
      await t.finish(2);
      await t.settle(10_000);
      expect(t.boundaries()).toEqual([true, true]);
      expect(t.sent).toEqual(['first', 'second', 'third']);
    } finally {
      await t.dispose();
    }
  });

  it('ends a second turn whose terminal never arrives through the session stall limit', async () => {
    const t = await firstTurnAwaitingTerminal(45 * 60_000);
    try {
      await t.enqueue('second');
      await t.finish(1);
      await t.enqueue('third');
      await t.replyAndGoIdle('second-reply');
      await t.settle(44 * 60_000);
      expect(t.reconcile).not.toHaveBeenCalled();
      expect(t.sent).toEqual(['first', 'second']);
      await t.settle(3 * 60_000);
      expect(t.projection()).toMatchObject({
        error: expect.stringContaining('no activity at all for 45 minutes'),
        recovery: { kind: 'active-turn' },
      });
      expect(t.sent).toEqual(['first', 'second']);
      expect(t.boundaries()).toEqual([true, false]);
    } finally {
      await t.dispose();
    }
  });

  it('still reconciles the first turn after the existing wait when its terminal never arrives', async () => {
    const t = await firstTurnAwaitingTerminal();
    try {
      await t.enqueue('second');
      await t.settle(2_750);
      expect(t.reconcile).not.toHaveBeenCalled();
      await t.settle(500);
      expect(t.reconcile).toHaveBeenCalledOnce();
      expect(t.boundaries()).toEqual([false]);
      expect(t.sent).toEqual(['first', 'second']);
    } finally {
      await t.dispose();
    }
  });
});
