import { compactInputOptions } from '../sessionControlCore.js';
import { isShadowedCompanionSession } from '../botSessionInputGuard.js';
import type { InputDeliveryReceipt } from '@cindy/device-link';
import { readFileSync } from 'node:fs';
import { createSourceFile, isObjectLiteralExpression, isVariableStatement, ScriptTarget, transpileModule } from 'typescript';
import { isScopedPeer } from '@cindy/device-link';
import { CONTINUE_AFTER_APP_EXIT_PROMPT } from '@cindy/maker-shared/synthetic-trigger';
import { readExpectedTailRecoveryId } from '@cindy/maker-shared/agent-input-projection';
import { throwIpcError } from '../../utils/ipcValidate.js';
import { AgentInputCoordinator, markManualSchedulerContinuation } from '../agent-input-coordinator.desktop.js';
import { stampTrustedDesktopQueuedOrigin, stampTrustedDeviceLinkQueuedOrigin } from '../makerSendTransaction.js';
import { stampMobileClientOrigin } from '../mobileClientPromptNote.js';
import type { hydrateQueuedAgentReferences, MessageLinkDevice } from '../agentInputReferences.js';
import type { CatalogModel, ModelInterfaceSnapshot } from '@cindy/model-providers';
import { createModelImageInputUnsupportedError } from '../../../shared/inputError.js';
import { isTextOnlyCodexRoute } from '../../maker-host/sessionImageInputCore.js';
import { configureSessionModelInterfaceStorage, sessionModelInterface } from '../../maker-host/session-model-interface.js';
import { getAgentInputAttachmentBlockType, isAutomaticInputOriginKind, isOrcaPeerDeliveryItem, resolveOrcaPeerHostNoticeClientId, shouldTouchInputActivity, type AgentInputCreateOpts, type AgentInputProjection, type AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import type { SchedulerQueuedPreparation } from '../schedulerQueuedPreparation.js';
import type { SavedUsageLimitWait } from '../usageLimitRecoveryStore.js';
import type { UsageLimitAutoResume } from '../usageLimitAutoResume.js';
import { classifyNetworkRecoveryReason, isHardOfflineFailure } from '../networkRecoveryAutoResume.js';
import { readStructuredUsageResetAt } from '../../goal-host/usageLimit.js';
import { parseGeminiInputRateLimit } from '@cindy/maker-shared/error-redaction';
import { createSchedulerQueueBridge } from '../schedulerQueueBridge.js';
import { MAKER_INVOKE } from '../channels.js';
import { pluginEngineHostProviderIdFromProviderId } from '../../../shared/pluginEngines.js';
import { parseOrcaRemoteLead } from '../../../shared/orcaRemoteWorker.js';
import { parseScheduledModelBaseline } from '../../../shared/scheduledModelBaseline.js';
import { readTurnStopNote, type createTurnEndRecorder } from '../turnEndRecorder.js';
import type { InstallSessionTurnObserverDeps } from '../sessionTurnObserver.js';
import { stampSharedTaskInput } from '../sharedTaskInput.js';
import { applySessionExecutionPause } from '../sessionExecutionActions.js';
import type { SharedTaskPeerCapture } from '../../device-link/sharedTaskDispatch.js';
import type { SessionRowSnapshot } from '../../localDb/sessionDispatchSnapshot.js';

const source = readFileSync(new URL('../register.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const enqueueChannel = source.indexOf('    MAKER_INVOKE.INPUT_ENQUEUE,');
const enqueueStart = source.lastIndexOf('  ipcMain.handle(', enqueueChannel);
const enqueueEnd = source.indexOf('\n  );', enqueueChannel);
if (enqueueChannel < 0 || enqueueStart < 0 || enqueueEnd < enqueueChannel) throw new Error('INPUT_ENQUEUE registration not found');
const imageGateStart = source.indexOf('  async function assertLocalCodexImageInput(');
const imageGateEnd = source.indexOf('\n  }\n', imageGateStart);
if (imageGateStart < 0 || imageGateEnd < imageGateStart) throw new Error('Local Codex image input check not found');
const imageGate = source.slice(imageGateStart, imageGateEnd + '\n  }\n'.length);
const directSendStart = source.indexOf('      sendToAgentAccepted: async (sessionId, message, createOpts, sendOpts) => {');
const directSendEnd = source.indexOf('\n      },\n', directSendStart);
if (directSendStart < 0 || directSendEnd < directSendStart) throw new Error('Direct send handler not found');
const compiledDirectSend = transpileModule(
  `${imageGate}\nreturn ({${source.slice(directSendStart, directSendEnd)}\n}}).sendToAgentAccepted;`,
  { compilerOptions: { target: ScriptTarget.ES2022 } },
).outputText;
const compiled = transpileModule(imageGate + source.slice(enqueueStart, enqueueEnd + '\n  );'.length), {
  compilerOptions: { target: ScriptTarget.ES2022 },
}).outputText;
const steerChannel = source.indexOf('    MAKER_INVOKE.INPUT_STEER,');
const steerStart = source.lastIndexOf('  ipcMain.handle(', steerChannel);
const steerEnd = source.indexOf('\n  );', steerChannel);
if (steerChannel < 0 || steerStart < 0 || steerEnd < steerChannel) throw new Error('INPUT_STEER registration not found');
const compiledSteer = transpileModule(imageGate + source.slice(steerStart, steerEnd + '\n  );'.length), {
  compilerOptions: { target: ScriptTarget.ES2022 },
}).outputText;
const directSteerChannel = source.indexOf('    MAKER_INVOKE.STEER,');
const directSteerStart = source.lastIndexOf('  ipcMain.handle(', directSteerChannel);
const directSteerEnd = source.indexOf('\n  );', directSteerChannel);
if (directSteerChannel < 0 || directSteerStart < 0 || directSteerEnd < directSteerChannel) throw new Error('STEER registration not found');
const compiledDirectSteer = transpileModule(imageGate + source.slice(directSteerStart, directSteerEnd + '\n  );'.length), {
  compilerOptions: { target: ScriptTarget.ES2022 },
}).outputText;

const quotaHandlerStart = source.indexOf('    onUsageLimitedTurnError: (sessionId, signals, item, candidateToken');
const quotaHandlerEnd = source.indexOf('    onResumableTurnErrorDiscarded:', quotaHandlerStart);
if (quotaHandlerStart < 0 || quotaHandlerEnd < quotaHandlerStart) throw new Error('Quota terminal handler not found');
const compiledQuotaHandler = transpileModule(`return ({${source.slice(quotaHandlerStart, quotaHandlerEnd)}}).onUsageLimitedTurnError;`, {
  compilerOptions: { target: ScriptTarget.ES2022 },
}).outputText;
const groupFallbackStart = source.indexOf('function waitForUsageLimitAfterGroup(');
const groupFallbackEnd = source.indexOf('export function isSchedulerAutoResumePending(', groupFallbackStart);
if (groupFallbackStart < 0 || groupFallbackEnd < groupFallbackStart) throw new Error('Group quota fallback not found');
const compiledGroupFallback = transpileModule(
  `${source.slice(groupFallbackStart, groupFallbackEnd)}\nreturn waitForUsageLimitAfterGroup;`,
  { compilerOptions: { target: ScriptTarget.ES2022 } },
).outputText;

const shadowedRowStart = source.indexOf('  const isShadowedRemoteCopyRow = (');
const shadowedRowEnd = source.indexOf('\n\n', shadowedRowStart);
if (shadowedRowStart < 0 || shadowedRowEnd < shadowedRowStart) throw new Error('Shadowed copy check not found');
const compiledShadowedRowCheck = transpileModule(
  `${source.slice(shadowedRowStart, shadowedRowEnd)}\nreturn isShadowedRemoteCopyRow;`,
  { compilerOptions: { target: ScriptTarget.ES2022 } },
).outputText;

function createShadowedRowCheck(isCompanionShadowed: (botId: string) => boolean = () => false) {
  return new Function('isShadowedCompanionSession', 'isCompanionShadowed', compiledShadowedRowCheck)(
    isShadowedCompanionSession, isCompanionShadowed,
  ) as (remote: boolean, row: unknown) => boolean;
}

const receiptReportStart = source.indexOf('  let shadowedReceiptReadWarnedAt');
if (receiptReportStart < 0) throw new Error('Receipt failure report not found');
const compiledReceiptReport = transpileModule(
  `${source.slice(receiptReportStart, shadowedRowStart)}\nreturn reportShadowedReceiptReadFailure;`,
  { compilerOptions: { target: ScriptTarget.ES2022 } },
).outputText;

function createReceiptReadReport(warn: (...args: unknown[]) => void = () => undefined) {
  return new Function('log', compiledReceiptReport)({ warn }) as () => void;
}

export function createSchedulerDispatchRecoveryHarness(touchSessionActivityInDb?: (id: string, atMs?: number) => void) {
  const segment = (start: string, end: string) => {
    const from = source.indexOf(start);
    const to = source.indexOf(end, from + start.length);
    if (from < 0 || to < 0) throw new Error('Missing scheduler dispatch wiring: ' + start);
    return source.slice(from, to);
  };
  const pending = new Map<string, { runId: string; attemptToken: number; retryClientId?: string; usageLimitToken?: number; networkRecoveryToken?: number }>();
  const bindings = {
    pendingSchedulerAutoResumeRunBySession: pending,
    touchSessionActivityInDb, shouldTouchInputActivity, isOrcaPeerDeliveryItem, resolveOrcaPeerHostNoticeClientId,
    orcaPeerCollabHubForEvents: null,
    orcaInterAgentDispatcher: { discardQueuedOrcaInterAgentAcceptedCallback() {} },
    schedulerFailureDetail: (message: string) => message,
    settleTaskActionInput: async () => {}, welcomeDispatchReceipts: { settle() {} },
    noteRestoredQuestionInputAccepted: () => {},
    autoResumeAttemptToken: (item: AgentInputQueuedMessage) => item.autoResume ? item.autoResumeInfo?.sessionTotal ?? null : null,
  };
  const body = [
    segment('function beginSchedulerAutoResume(', 'function notifySchedulerAutoResumeFailed('),
    segment('function isSchedulerAutoResumePending(', 'export function isSchedulerSharedReconnectPending('),
    'return {beginSchedulerAutoResume, isSchedulerAutoResumePending, bindSchedulerRetryDispatch,',
    segment('    onSteerAccepted: async', '    getSchedulerRunSignal:'),
    segment('    onDispatchedUserTurn: async', '    noteSessionClearBoundary,'),
    segment('    onSchedulerQueueHeadRetryClaim:', '    onUiRetry:'),
    '};',
  ].join('\n');
  type Ports = ConstructorParameters<typeof AgentInputCoordinator>[0];
  const compiled = transpileModule(body, { compilerOptions: { target: ScriptTarget.ES2022 } }).outputText;
  const wired = new Function(...Object.keys(bindings), compiled)(...Object.values(bindings)) as {
    beginSchedulerAutoResume(id: string, runId: string, token: number, error?: string): void;
    bindSchedulerRetryDispatch: NonNullable<Ports['bindSchedulerRetryDispatch']>;
    isSchedulerAutoResumePending(id: string, runId: string, turn?: { sessionInstanceId?: string; turnGeneration?: number }): boolean;
    onSteerAccepted: NonNullable<Ports['onSteerAccepted']>;
    onDispatchedUserTurn: NonNullable<Ports['onDispatchedUserTurn']>;
    onSchedulerQueueHeadRetryClaim: NonNullable<Ports['onSchedulerQueueHeadRetryClaim']>;
  };
  return { ...wired, pending };
}

export function createUsageLimitedTurnErrorHarness(bindings: Record<string, unknown>) {
  const fallbackPorts = { classifyNetworkRecoveryReason, isHardOfflineFailure, isHostLocallyOffline: () => false, net: { isOnline: () => true }, ...bindings };
  const fallback = new Function(...Object.keys(fallbackPorts), compiledGroupFallback)(...Object.values(fallbackPorts)) as UsageLimitAutoResume['onTurnError'];
  const ports = {
    mixedProviderCanRetryTurn: () => true,
    workerInputs: new WeakSet<object>(),
    modelGroupInputs: new WeakMap<object, string>(),
    readStructuredUsageResetAt,
    isSmartRoutedTurn: () => false,
    ...bindings,
    waitForUsageLimitAfterGroup: fallback,
  };
  const handler = new Function(...Object.keys(ports), compiledQuotaHandler)(...Object.values(ports)) as
    NonNullable<ConstructorParameters<typeof AgentInputCoordinator>[0]['onUsageLimitedTurnError']>;
  return Object.assign(handler, { fallback });
}

const stopStart = source.indexOf('  ipcMain.handle(MAKER_INVOKE.INPUT_STOP,');
const stopEnd = source.indexOf('  ipcMain.handle(MAKER_INVOKE.INPUT_RESUME,', stopStart);
if (stopStart < 0 || stopEnd < stopStart) throw new Error('INPUT_STOP handler not found');
const compiledStop = transpileModule(source.slice(stopStart, stopEnd), {
  compilerOptions: { target: ScriptTarget.ES2022 },
}).outputText;

const observerDepsStart = source.indexOf('const sessionTurnObserverDependencies = {');
const observerDepsEnd = source.indexOf('\n};', observerDepsStart);
if (observerDepsStart < 0 || observerDepsEnd < observerDepsStart) throw new Error('Session turn observer wiring not found');
const observerDepsSource = source.slice(observerDepsStart, observerDepsEnd + 3);

export function readObjectProperty(objectSource: string, name: string): string {
  const file = createSourceFile('wiring.ts', objectSource, ScriptTarget.ES2022, true);
  const [statement] = file.statements;
  const literal = statement && isVariableStatement(statement) ? statement.declarationList.declarations[0]?.initializer : undefined;
  const property = literal && isObjectLiteralExpression(literal)
    ? literal.properties.find((candidate) => candidate.name?.getText(file) === name) : undefined;
  if (!property) throw new Error(`${name} wiring not found`);
  return property.getText(file);
}

export function createSendWithdrawnHook(turnEndRecorder: ReturnType<typeof createTurnEndRecorder>) {
  const hook = transpileModule(`return { ${readObjectProperty(observerDepsSource, 'onSendWithdrawn')} };`, {
    compilerOptions: { target: ScriptTarget.ES2022 },
  }).outputText;
  return new Function('turnEndRecorder', hook)(turnEndRecorder) as Required<Pick<InstallSessionTurnObserverDeps, 'onSendWithdrawn'>>;
}

const quotaStart = source.indexOf('async function restoreSavedUsageLimitWait(');
const quotaEnd = source.indexOf('export async function restoreUsageLimitWaits(', quotaStart);
if (quotaStart < 0 || quotaEnd <= quotaStart) throw new Error('Quota restore entry not found');
const compiledQuotaRestore = transpileModule(`${source.slice(quotaStart, quotaEnd)}\nreturn restoreSavedUsageLimitWait;`, {
  compilerOptions: { target: ScriptTarget.ES2022 },
}).outputText;

export function createSavedQuotaRestoreHarness(coordinator: AgentInputCoordinator, options: {
  readAll: () => SavedUsageLimitWait[];
  validate: () => Promise<boolean>;
  isEligible?: (sessionId: string, options?: { accountSwitch?: boolean }) => Promise<boolean>;
  restore?: (sessionId: string, token: number, resumeAt: number, attempts: number, groupQuota: boolean,
    minuteLimit: boolean, accountSwitch: boolean) => boolean;
}) {
  const bindings = {
    agentInputCoordinatorHolder: coordinator,
    usageLimitRecoverySuspended: false,
    savedUsageLimitWaits: new Map(),
    app: { isPackaged: true },
    usageLimitRecoveryStore: { readAll: options.readAll, take: async () => true },
    activeOwnerScopeKey: () => 'owner',
    isSavedUsageLimitWaitValid: options.validate,
    isUsageLimitAutoResumeEligible: options.isEligible ?? (async () => true),
    forgetSavedUsageLimitWait: () => {},
    parseGeminiInputRateLimit,
    usageLimitAutoResume: { restore: options.restore ?? (() => true) },
  };
  return new Function(...Object.keys(bindings), compiledQuotaRestore)(...Object.values(bindings)) as
    (sid: string) => Promise<void>;
}

export function createInputRetryHarness(coordinator: AgentInputCoordinator) {
  const channel = source.indexOf('    MAKER_INVOKE.INPUT_RETRY_LAST_ERROR,');
  const start = source.lastIndexOf('  ipcMain.handle(', channel);
  const end = source.indexOf('\n  );', channel);
  if (channel < 0 || start < 0 || end < channel) throw new Error('INPUT_RETRY_LAST_ERROR handler not found');
  const program = transpileModule(source.slice(start, end + '\n  );'.length), {
    compilerOptions: { target: ScriptTarget.ES2022 },
  }).outputText;
  type Handler = (event: unknown, sessionId: string, options: unknown) => Promise<AgentInputProjection>;
  let handler!: Handler;
  const bindings = {
    ipcMain: { handle: (_channel: string, callback: Handler) => { handler = callback; } },
    MAKER_INVOKE, inputCoordinator: coordinator, requireSessionId: (id: string) => id,
    isDeviceLinkInvoke: () => false, assertRemoteInputControlBoundary: async () => {},
    readExpectedTailRecoveryId, throwIpcError,
  };
  new Function(...Object.keys(bindings), program)(...Object.values(bindings));
  return (sessionId: string, options: unknown) => handler({}, sessionId, options);
}

export function createInputResumeHarness(coordinator: AgentInputCoordinator, sharedTask = false) {
  const end = source.indexOf('  ipcMain.handle(MAKER_INVOKE.IMAGES_RETRY,', stopEnd);
  if (end < stopEnd) throw new Error('INPUT_RESUME handler not found');
  const program = transpileModule(source.slice(stopEnd, end), {
    compilerOptions: { target: ScriptTarget.ES2022 },
  }).outputText;
  type Handler = (event: unknown, sessionId: string, options?: unknown) => Promise<AgentInputProjection>;
  let handler!: Handler;
  const bindings = {
    ipcMain: { handle: (_channel: string, callback: Handler) => { handler = callback; } },
    MAKER_INVOKE, inputCoordinator: coordinator, requireSessionId: (id: string) => id,
    isDeviceLinkInvoke: () => sharedTask, assertRemoteInputControlBoundary: async () => {},
    getDeviceLinkInvokeContext: () => ({ sharedTask }), applySessionExecutionPause,
    sessionExecutionInteractions: undefined,
  };
  new Function(...Object.keys(bindings), program)(...Object.values(bindings));
  return (sessionId: string, options?: unknown) => handler({}, sessionId, options);
}

export function createInputStopHarness(harness: { coordinator: AgentInputCoordinator; abortSession: (id: string) => Promise<void> }, options: {
  remote?: boolean;
  awaitQueuePersistence?: (sid: string) => Promise<void>;
  savedQuotaWait?: { id: string; sessionId: string };
  cancelQuotaWait?: (sid: string, id: string) => Promise<boolean>;
  quotaReadError?: Error;
  turnEndRecorder?: Pick<ReturnType<typeof createTurnEndRecorder>, 'noteStop'>;
} = {}) {
  let stop!: (event: object, sid: string, opts?: unknown) => Promise<AgentInputProjection>;
  const noop = () => undefined;
  const bindings = {
    ipcMain: { handle: (_name: string, fn: typeof stop) => { stop = fn; } },
    MAKER_INVOKE: { INPUT_STOP: 'maker:input:stop' },
    inputCoordinator: harness.coordinator,
    requireSessionId: (sid: string) => sid,
    isDeviceLinkInvoke: () => options.remote ?? true,
    assertRemoteInputControlBoundary: async () => {},
    receiveExplicitStop: () => noop,
    turnEndRecorder: options.turnEndRecorder ?? { noteStop: noop },
    readTurnStopNote,
    readDeviceLinkInvokeSourceDevice: noop,
    abortInputSession: harness.abortSession,
    interruptUpstreamMergeTurn: async () => {},
    reviewRunControl: { noteReviewerStopRequested: noop },
    notePromptPredictionSessionStopped: noop,
    getGhostPipeDispatcher: () => ({ cancelSessionCalls: noop }),
    resetAutomaticRecoveryForExplicitStop: noop,
    pauseGoalBeforeExplicitStop: async () => {},
    getAgentIslandService: () => null,
    awaitAgentInputQueueSnapshotPersistence: options.awaitQueuePersistence ?? (async () => {}),
    usageLimitRecoveryStore: {
      readAll: () => options.savedQuotaWait ? [options.savedQuotaWait] : [],
      readAllStrict: () => {
        if (options.quotaReadError) throw options.quotaReadError;
        return options.savedQuotaWait ? [options.savedQuotaWait] : [];
      },
      take: options.cancelQuotaWait ?? (async () => true),
    },
    throwIpcError: (code: string, message: string) => { throw Object.assign(new Error(message), { code }); },
    turnNotificationRegistry: { clearSession: noop, onUserAction: noop },
    log: { warn: noop },
  };
  new Function(...Object.keys(bindings), compiledStop)(...Object.values(bindings));
  return (sid: string, opts?: unknown) => stop({}, sid, opts);
}

const boundaryStart = source.indexOf('  const assertRemoteInputControlBoundary =');
const boundaryEnd = source.indexOf('  ipcMain.handle(MAKER_INVOKE.INPUT_GET_PROJECTION,', boundaryStart);
const compactStart = source.lastIndexOf('  ipcMain.handle(', source.indexOf('    MAKER_INVOKE.INPUT_COMPACT,'));
const compactEnd = source.lastIndexOf('  ipcMain.handle(', source.indexOf('    MAKER_INVOKE.INPUT_STEER,'));
if (boundaryStart < 0 || boundaryEnd < boundaryStart || compactStart < 0 || compactEnd < compactStart) {
  throw new Error('INPUT_COMPACT handler or boundary not found');
}
const compiledCompact = transpileModule(source.slice(boundaryStart, boundaryEnd) + source.slice(compactStart, compactEnd), {
  compilerOptions: { target: ScriptTarget.ES2022 },
}).outputText;

export function createRemoteCompactHarness(
  inputCoordinator: Pick<AgentInputCoordinator, 'compact' | 'getGeneration' | 'isGenerationCurrent'
    | 'observeClearBoundary' | 'getClearBoundaryMs' | 'getInputAbortSignal' | 'ensureQueueRestored'>,
  providerId: string,
) {
  type Handler = (event: object, sid: string, opts: AgentInputCreateOpts) => Promise<AgentInputProjection>;
  let handler!: Handler;
  const row = { providerId, clearedAt: null };
  const bindings = {
    MAKER_INVOKE,
    ipcMain: { handle: (_channel: string, fn: Handler) => { handler = fn; } },
    requireSessionId: (sid: string) => sid,
    isDeviceLinkInvoke: () => true,
    assertReviewExternalInputAllowed: async () => {},
    getInputSessionRow: async () => row,
    retryPendingInputClearBoundary: async () => row,
    assertRemoteInputClearNotInFlight: () => {},
    readRemoteInputClearBoundaryPrecondition: () => ({ present: false }),
    assertExpectedRemoteInputClearBoundary: () => {},
    throwIpcError: (code: string, message: string) => { throw Object.assign(new Error(message), { code }); },
    pluginEngineHostProviderIdFromProviderId,
    compactInputOptions,
    inputCoordinator,
  };
  new Function(...Object.keys(bindings), compiledCompact)(...Object.values(bindings));
  return (sid: string, opts: AgentInputCreateOpts) => handler({}, sid, opts);
}

export interface CodexImageRoute {
  model: Partial<CatalogModel> & { id: string };
  pinnedImageInput?: boolean;
  beforeRead?: () => Promise<void>;
  row?: Record<string, unknown>;
  switching?: 'control' | 'agent' | 'restored-agent' | 'during-check';
  modelGroupBound?: boolean;
}

function createImageGateBindings(route: CodexImageRoute | undefined) {
  let generation = 0;
  const providerId = 'fixture-codex';
  const pendingSwitches = new Map<string, object>(route?.switching === 'agent' ? [['local-codex', {}]] : []);
  configureSessionModelInterfaceStorage(() => null);
  if (route?.pinnedImageInput !== undefined) {
    const selection: ModelInterfaceSnapshot = {
      profileId: 'pinned', providerId, revision: 'fixture', api: 'openai-responses',
      wireModelId: route.model.id, compatibility: [], preferred: true,
      route: { baseUrl: 'https://fixture.invalid/v1', wireProtocol: 'openai-responses' },
      defaults: { supportsImageInput: route.pinnedImageInput },
    };
    sessionModelInterface('local-codex', providerId, 'codex',
      { ...route.model, selectedInterface: selection } as CatalogModel);
  }
  return {
    getSessionRowSnapshot: async () => {
      await route?.beforeRead?.();
      return route
        ? { source: 'desktop', status: 'active', agentKind: 'codex', providerId, model: route.model.id, ...route.row }
        : null;
    },
    getSessionRuntimeControlSnapshot: () => ({ generation, pending: route?.switching === 'control' }),
    agentSwitchPending: {
      get: (id: string) => pendingSwitches.get(id),
      restore: async (id: string) => {
        if (route?.switching === 'restored-agent' && id === 'local-codex') pendingSwitches.set(id, {});
      },
    },
    parseScheduledModelBaseline,
    maker: { getSession: () => null },
    hasSessionProvider: () => false,
    getSessionProvider: () => null,
    isSessionSharedTaskActive: () => false,
    activeModelGroupBinding: async () => {
      if (route?.switching === 'during-check') generation += 1;
      return route?.modelGroupBound ? { selection: { type: 'route', id: 'fixture-route' } } : null;
    },
    getActiveCatalog: () => ({ providers: [{ id: providerId, models: { codex: route ? [route.model] : [] } }] }),
    isTextOnlyCodexRoute,
    createModelImageInputUnsupportedError,
  };
}

const throwCodedError = (code: string, message: string) => { throw Object.assign(new Error(message), { code }); };

export function createDirectSendHarness(route: CodexImageRoute, options: {
  remote?: boolean;
  send: (sessionId: string, message: unknown) => Promise<unknown>;
}) {
  const owner = {};
  const bindings = {
    ...createImageGateBindings(route),
    handoffProvisioningHolder: null,
    getCurrentDbClientSnapshot: () => owner,
    withSessionPermissionChange: async () => undefined,
    isDeviceLinkInvoke: () => options.remote ?? false,
    sendToAgentAccepted: options.send,
    stampDirectDeviceInput: () => undefined,
    attachTrustedDesktopSendContext: () => undefined,
    throwIpcError: throwCodedError,
  };
  return new Function(...Object.keys(bindings), compiledDirectSend)(...Object.values(bindings)) as
    (sessionId: string, message: unknown, createOpts?: unknown) => Promise<unknown>;
}

export function createDirectSteerHarness(route: CodexImageRoute, options: {
  remote?: boolean;
  steer: (sessionId: string, message: unknown) => Promise<unknown>;
  getCurrentDbClientSnapshot?: () => object | null;
}) {
  const defaultOwner = {};
  const bindings = {
    ...createImageGateBindings(route),
    handoffProvisioningHolder: null,
    getCurrentDbClientSnapshot: options.getCurrentDbClientSnapshot ?? (() => defaultOwner),
    isDeviceLinkInvoke: () => options.remote ?? false,
    assertTrustedAppRendererEvent: () => undefined,
    assertRemoteInputControlBoundary: async () => undefined,
    stripMainOnlySendOpts: (opts: unknown) => opts,
    attachMainOwnedInputBoundary: (opts: unknown) => opts,
    stampDirectDeviceInput: (message: unknown) => message,
    attachTrustedDesktopSendContext: () => undefined,
    steerToAgentWithTopicGuard: options.steer,
    throwIpcError: throwCodedError,
  };
  let handler!: (event: object, sessionId: string, message: unknown, sendOpts?: unknown) => Promise<unknown>;
  const ipcMain = { handle: (_channel: string, fn: typeof handler) => { handler = fn; } };
  new Function('ipcMain', 'MAKER_INVOKE', ...Object.keys(bindings), compiledDirectSteer)(
    ipcMain, MAKER_INVOKE, ...Object.values(bindings),
  );
  return (sessionId: string, message: unknown, sendOpts?: unknown) =>
    handler({}, sessionId, message, sendOpts);
}

export function createInputSteerHarness(coordinator: AgentInputCoordinator, options: {
  remote?: boolean;
  mobile?: boolean;
  codexImageRoute?: CodexImageRoute;
  holdStartupImageCheck?: (sid: string) => (() => void) | undefined;
  noteStartupUserInput?: (sid: string, text: string, clientId?: string) => void;
  isCompanionShadowed?: (botId: string) => boolean;
  getInputSessionRow?: () => Promise<Partial<SessionRowSnapshot> & { clearedAt: number | null }>;
  assertReviewExternalInputAllowed?: (sid: string) => void | Promise<void>;
  assertBotDmThreadInputAllowed?: (sid: string, owner: unknown) => void | Promise<void>;
  observeLocalInputClearBoundary?: (sid: string) => void | Promise<void>;
  hydrateQueuedAgentReferences?: (item: AgentInputQueuedMessage) => AgentInputQueuedMessage | Promise<AgentInputQueuedMessage>;
} = {}) {
  const { remote = true, mobile = false } = options;
  const noop = () => undefined;
  const sameItem = (item: AgentInputQueuedMessage) => item;
  const owner = {};
  const bindings = {
    inputCoordinator: coordinator,
    handoffProvisioningHolder: null,
    requireSessionId: (id: string) => id,
    requireQueuedMessage: sameItem,
    prepareSharedTaskInput: (_sid: string, item: AgentInputQueuedMessage) => item,
    getCurrentDbClientSnapshot: () => owner,
    assertBotDmThreadInputAllowed: options.assertBotDmThreadInputAllowed ?? (async () => {}),
    isDeviceLinkInvoke: () => remote,
    getDeviceLinkInvokeContext: () => remote ? { controllerDeviceId: 'lead-computer' } : null,
    parseOrcaRemoteLead,
    isMobileControllerInvoke: () => mobile,
    readDeviceLinkInvokeSourceDevice: () => mobile
      ? { deviceId: 'phone', name: 'Phone', platform: 'android' }
      : { deviceId: 'lead-computer', name: 'Lead Computer', platform: 'windows' },
    readClaimedUiLanguage: noop,
    readClaimedClassicalStyle: noop,
    getResolvedMainLocale: () => 'zh-CN',
    getMainClassicalStyle: () => 'prose',
    getInputSessionRow: options.getInputSessionRow ?? (async () => ({ clearedAt: null })),
    isShadowedRemoteCopyRow: createShadowedRowCheck(options.isCompanionShadowed),
    getMakerIfReady: () => null,
    remoteInputClientIdWasPersisted: () => false,
    materializeQueuedOssAttachmentsDeferred: async (_sid: string, item: AgentInputQueuedMessage) => ({ item }),
    hydrateQueuedAgentReferences: options.hydrateQueuedAgentReferences ?? sameItem,
    stampTurnUiLanguage: sameItem,
    stampTrustedDesktopQueuedOrigin,
    stampTrustedDeviceLinkQueuedOrigin,
    stampMobileClientOrigin,
    isAutomaticInputOriginKind,
    holdStartupImageCheck: options.holdStartupImageCheck ?? noop,
    noteStartupUserInput: options.noteStartupUserInput ?? noop,
    claimRestoredQuestionFollowUp: noop,
    releaseRestoredQuestionFollowUp: noop,
    settleRestoredQuestionFollowUp: noop,
    getAgentInputAttachmentBlockType,
    ...createImageGateBindings(options.codexImageRoute),
    prepareDeviceLinkAutoTitle: async () => noop,
    queuedAttachmentOwnership: { activateCurrentOwner: noop, restoreCurrentOwner: noop },
    trustedDesktopSteerText: { run: (_text: string, run: () => Promise<unknown>) => run() },
    throwIpcError: throwCodedError,
    ...Object.fromEntries([
      'assertTrustedAppRendererEvent',
      'assertRemoteInputClearNotInFlight',
      'readRemoteInputClearBoundaryPrecondition',
      'assertExpectedRemoteInputClearBoundary', 'registerQueuedAttachmentOwnership',
      'discardSpecificQueuedAttachmentOwnership', 'markQueuedAttachmentDurableAfterSnapshot',
    ].map(name => [name, noop])),
    assertReviewExternalInputAllowed: options.assertReviewExternalInputAllowed ?? noop,
    observeLocalInputClearBoundary: options.observeLocalInputClearBoundary ?? noop,
  };
  type SteerHandler = (event: object, sid: string, item: AgentInputQueuedMessage, opts?: unknown) => Promise<boolean>;
  const handlers = new Map<string, SteerHandler>();
  const ipcMain = { handle: (channel: string, fn: SteerHandler) => handlers.set(channel, fn) };
  new Function('ipcMain', 'MAKER_INVOKE', ...Object.keys(bindings), compiledSteer)(
    ipcMain, MAKER_INVOKE, ...Object.values(bindings),
  );
  const steer = handlers.get(MAKER_INVOKE.INPUT_STEER);
  if (!steer) throw new Error('INPUT_STEER handler was not registered');
  return { steer };
}

export function createInputEnqueueHarness(coordinator: AgentInputCoordinator, options: {
  remote?: boolean;
  mobile?: boolean;
  controllerDeviceId?: string;
  sharedTask?: { capture: SharedTaskPeerCapture; task: AgentInputCreateOpts };
  awaitQueuePersistence?: (sid: string) => Promise<void>;
  assertBotDmThreadInputAllowed?: (sid: string) => Promise<void>;
  holdStartupImageCheck?: (sid: string) => (() => void) | undefined;
  noteStartupUserInput?: (sid: string, text: string, clientId?: string) => void;
  wasPersisted?: (sid: string, clientId: string) => boolean;
  isCompanionShadowed?: (botId: string) => boolean;
  readDeliveryReceiptState?: (sid: string, clientId: string) => InputDeliveryReceipt['state'];
  warnReceiptReadFailure?: (...args: unknown[]) => void;
  materializeAttachments?: (item: AgentInputQueuedMessage) => Promise<{
    item: AgentInputQueuedMessage; cleanupBeforeAcceptance?: () => Promise<void>;
  }>;
  prepareAutoTitle?: (sid: string) => Promise<() => void>;
  getInputSessionRow?: () => Promise<Partial<SessionRowSnapshot> & { clearedAt: number | null }>;
  observeLocalInputClearBoundary?: (sid: string) => Promise<(Partial<SessionRowSnapshot> & { clearedAt?: number | null }) | null | undefined>;
  restoreArchivedSessionForSend?: (sid: string, opts?: { routeLockHeld?: boolean }) => Promise<void>;
  withSendToSessionLock?: <T>(id: string, run: () => Promise<T>) => Promise<T>;
  resumeInterruptedScheduleRun?: typeof import('../../scheduler-host/index.desktop.js').resumeInterruptedScheduleRun;
  getSessionFsSnapshot?: () => Promise<{ planModeEnabled?: boolean } | null>;
  hydrateAgentReferences?: typeof hydrateQueuedAgentReferences;
  messageLinkDevice?: MessageLinkDevice;
  codexImageRoute?: CodexImageRoute;
} = {}) {
  const { remote = true, mobile = false, resumeInterruptedScheduleRun = async () => null } = options;
  const noop = () => undefined;
  const sameItem = (item: AgentInputQueuedMessage) => item;
  const owner = {};
  const acceptedCallbacks = new Map<string, () => void | Promise<void>>();
  const preparations = new Map<string, SchedulerQueuedPreparation>();
  const discardWatchers = new Map();
  const schedulerBridge = createSchedulerQueueBridge({
    coordinator, isSessionBusy: () => false, getSessionMeta: async () => null,
    getSessionRowSnapshot: async () => null, createId: () => 'unused-scheduler-id',
    preparations, discardWatchers, discardAcceptedCallback: id => { acceptedCallbacks.delete(id); },
    enqueue: async () => { throw new Error('Manual Continue must enqueue through its IPC handler'); },
  });
  const bindings = {
    inputCoordinator: coordinator,
    handoffProvisioningHolder: null,
    CONTINUE_AFTER_APP_EXIT_PROMPT,
    markManualSchedulerContinuation,
    resumeInterruptedScheduleRun,
    getSessionFsSnapshot: options.getSessionFsSnapshot ?? (async () => ({ planModeEnabled: false })),
    schedulerQueueBridgeHolder: schedulerBridge,
    schedulerQueuedPromptDiscardWatchers: discardWatchers,
    schedulerQueuedPromptPreparations: preparations,
    orcaInterAgentDispatcher: {
      registerQueuedOrcaInterAgentAcceptedCallback: (id: string, fn: () => void | Promise<void>) => acceptedCallbacks.set(id, fn),
      discardQueuedOrcaInterAgentAcceptedCallback: (id: string) => acceptedCallbacks.delete(id),
    },
    log: { warn: noop },
    requireSessionId: (id: string) => id,
    requireQueuedMessage: sameItem,
    prepareSharedTaskInput: (_sid: string, item: AgentInputQueuedMessage) =>
      options.sharedTask
        ? stampSharedTaskInput(item, options.sharedTask.capture, options.sharedTask.task)
        : item,
    getCurrentDbClientSnapshot: () => owner,
    assertBotDmThreadInputAllowed: (sid: string) => options.assertBotDmThreadInputAllowed?.(sid),
    isDeviceLinkInvoke: () => remote,
    getDeviceLinkInvokeContext: () => remote ? {
      controllerDeviceId: options.controllerDeviceId ?? 'lead-computer',
      sharedTask: options.sharedTask?.capture,
    } : null,
    parseOrcaRemoteLead,
    isScopedPeer,
    isMobileControllerInvoke: () => mobile,
    readDeviceLinkInvokeSourceDevice: () => mobile
      ? { deviceId: 'phone', name: 'Phone', platform: 'android' }
      : { deviceId: 'lead-computer', name: 'Lead Computer', platform: 'windows' },
    readClaimedUiLanguage: noop,
    readClaimedClassicalStyle: noop,
    getResolvedMainLocale: () => 'zh-CN',
    getMainClassicalStyle: () => 'prose',
    getInputSessionRow: options.getInputSessionRow ?? (async () => ({ clearedAt: null })),
    observeLocalInputClearBoundary: options.observeLocalInputClearBoundary ?? noop,
    restoreArchivedSessionForSend: options.restoreArchivedSessionForSend ?? (async () => undefined),
    withSendToSessionLock: options.withSendToSessionLock ?? ((_id: string, run: () => Promise<unknown>) => run()),
    getMakerIfReady: () => null,
    beginRemoteSendTrace: noop,
    remoteInputClientIdWasPersisted: options.wasPersisted ?? (() => false),
    hasInputDeliveryCancellation: () => false,
    awaitAgentInputQueueSnapshotPersistence: options.awaitQueuePersistence ?? noop,
    materializeQueuedOssAttachmentsDeferred: async (_sid: string, item: AgentInputQueuedMessage) =>
      options.materializeAttachments?.(item) ?? { item },
    isShadowedRemoteCopyRow: createShadowedRowCheck(options.isCompanionShadowed),
    reportShadowedReceiptReadFailure: createReceiptReadReport(options.warnReceiptReadFailure),
    readInputDeliveryReceipts: async (sid: string, clientIds: string[]) => clientIds.map(clientId => ({
      clientId, state: options.readDeliveryReceiptState?.(sid, clientId) ?? 'unknown',
    })),
    hydrateQueuedAgentReferences: options.hydrateAgentReferences ?? sameItem,
    readMessageLinkDevice: () => options.messageLinkDevice ?? { own: [] },
    stampTurnUiLanguage: sameItem,
    stampTrustedDesktopQueuedOrigin,
    stampTrustedDeviceLinkQueuedOrigin,
    stampMobileClientOrigin,
    isAutomaticInputOriginKind,
    holdStartupImageCheck: options.holdStartupImageCheck ?? noop,
    noteStartupUserInput: options.noteStartupUserInput ?? noop,
    claimRestoredQuestionFollowUp: noop,
    releaseRestoredQuestionFollowUp: noop,
    settleRestoredQuestionFollowUp: noop,
    getAgentInputAttachmentBlockType,
    ...createImageGateBindings(options.codexImageRoute),
    prepareDeviceLinkAutoTitle: options.prepareAutoTitle ?? (async () => noop),
    queuedAttachmentOwnership: { activateCurrentOwner: noop },
    throwIpcError: (code: string, message: string) => { throw Object.assign(new Error(message), { code }); },
    ...Object.fromEntries([
      'assertReviewExternalInputAllowed', 'assertTrustedAppRendererEvent', 'withSessionPermissionChange',
      'assertRemoteInputClearNotInFlight',
      'readRemoteInputClearBoundaryPrecondition',
      'assertExpectedRemoteInputClearBoundary', 'registerQueuedAttachmentOwnership',
      'discardSpecificQueuedAttachmentOwnership', 'markQueuedAttachmentDurableAfterSnapshot',
    ].map(name => [name, noop])),
  };
  type EnqueueHandler = (event: object, sid: string, item: AgentInputQueuedMessage, opts?: unknown) => Promise<AgentInputProjection>;
  const handlers = new Map<string, EnqueueHandler>();
  const ipcMain = { handle: (channel: string, fn: EnqueueHandler) => handlers.set(channel, fn) };
  new Function('ipcMain', 'MAKER_INVOKE', ...Object.keys(bindings), compiled)(ipcMain, MAKER_INVOKE, ...Object.values(bindings));
  const enqueue = handlers.get(MAKER_INVOKE.INPUT_ENQUEUE);
  if (!enqueue) throw new Error('INPUT_ENQUEUE handler was not registered');
  return { enqueue, acceptedCallbacks, preparations, schedulerBridge };
}
