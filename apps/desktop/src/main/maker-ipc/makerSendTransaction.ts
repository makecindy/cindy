import { DeviceLinkError } from '@cindy/device-link';
import type { SharedLiveQuotaRejection } from '../remote-agent/controller/proxyHandle.js';
import type { SharedCommandHandoff } from '../remote-agent/controller/sharedBackgroundHandoff.js';
import { remoteAgentLinkError, remoteAgentLinkGuidanceCode } from '../remote-agent/controller/runClient.js';
import type { PlanOrcaRosterNote } from './orcaTeamRosterNote.js';
import { readKnownOrcaSessionRole } from './orcaMcpHydrationCache.js';
import { byokModelRelayErrorReason } from '@cindy/maker-shared/error-redaction';
import { getSessionRuntimeGeneration, sessionRuntimeGenerationMatches } from './sessionRuntimeControl.js';
import { QUEUED_TURN_BATCH, QUEUED_TURN_BATCH_ATTEMPT, type QueuedTurnBatchAttempt } from './queuedTurnBatch.js';
import { QUEUED_MESSAGE_PROJECTION, type QueuedMessageProjection } from './queuedMessageProjection.js';
import {
  CodexAccountReadDeferred, currentCodexAccountReadRetryIdentity, codexAccountReadRetryIdentities,
  codexAccountReadRetryIdentityChanged,
} from '../subscription-accounts/accountServiceError.js';
import { getSessionProvider } from '../maker-host/session-provider-store.js';
import { PluginEngineAccountModelUnavailableError } from '../plugin-engine-accounts/accountSelectionFailure.js';
import { messageContainsImage } from '../model-groups/applyTurnRouting.js';
import {
  acceptedAttachmentReplay, type ACCEPTED_ATTACHMENT_REPLAY, type MaterializedAttachments, type OnInputPersisted,
} from './attachmentReplay.js';
import { readSharedTaskReplayAuthor, type SHARED_TASK_REPLAY_AUTHOR } from './sharedTaskReplay.js';
import {
  isIndependentSchedulerOrigin,
  TRUSTED_DESKTOP_QUEUE_ORIGIN,
  type TrustedDesktopQueueOriginReceipt,
} from './queuedInputOrigin.js';
export { TRUSTED_DESKTOP_QUEUE_ORIGIN, TRUSTED_DESKTOP_PI_COMMAND_SNAPSHOT, stampTrustedDesktopQueuedOrigin, stampTrustedDeviceLinkQueuedOrigin, restoreTrustedDesktopQueuedOrigin, revokeTrustedDesktopQueuedOrigin } from './queuedInputOrigin.js';
import { FORWARDED_REQUEST_RECEIPT } from '../../shared/forwardedRequest.js';
import { ACP_TOOL_FREE_TURN_UNSUPPORTED_MESSAGE } from '../../shared/inputError.js';
import { teammateRoutineReviewIntent } from '../../shared/botAutonomy.js';
import { SnapshotOperationDeadlineError } from '../utils/operationBudget.js';
import { isWorkingDirectoryNotReadyError } from './workingDirectoryPreflight.js';
import type { AutoReviewUserIntent, AutoReviewUserReferences } from '@cindy/maker-core';
import {
  projectAutoReviewUserReferences,
  withAutoReviewUserReferences,
  type AutoReviewQuotedMessage,
} from '@cindy/maker-shared/auto-review-intent';
import {
  AcpConnectionClosedError,
  AcpActionRequiredError,
  AcpResumeUnavailableError,
  AgentStartupCleanupPendingError,
  AgentStartupStoppedError,
  AgentStartupResourcesReleasedError,
  codexThreadStartupRejection,
  TurnDispatchRejectedError,
  TurnDispatchUnconfirmedError,
  PI_CACHE_RECOVERY_EXPECTATION,
  MODEL_REQUEST_CONTROL,
  CodexResumePreparationBlockedError,
  AUTO_REVIEW_SOURCE_CONTENT,
  AUTO_REVIEW_USER_INTENT,
  REPORT_UNKNOWN_TURN_OUTCOME,
  INHERITED_CAPABILITY_SELECTION,
  MAIN_OWNED_SEND_CONTEXT,
  ASYNC_QUESTION_ANSWER,
  PINNED_SKILL_INVOCATION,
  LIBRARY_READ_ROOT,
  defusePluginEngineWireEnvelope,
  type AgentKind,
  type EngineKind,
  type MainOwnedSendContext,
  type SessionSendOptions,
  type Session,
  type SessionSendResult,
  type UserMessage,
} from '@cindy/maker-core';
import {
  CODEX_RESUME_NOT_READY_WIRE_MESSAGE,
  buildLateSessionReferenceReadNote,
  type AgentSendToSessionHint,
  type AgentSessionReadHint,
} from '@cindy/maker-shared/agent-input-projection';
import {
  FEISHU_CARD_REPLY,
  appendNoteToMakerUserMessage,
  type AgentInputMakerMessage,
  type AgentInputQueuedMessage,
} from '../../shared/agentInputQueue.js';
import { getManagedWorktreeBasePath } from '../../shared/managedWorktreePaths.js';
import { readStartupReplayScope } from '../../shared/sharedTaskRecovery.js';
import { normalizeWorkingDirForStorage, workingDirEquals } from '../../shared/workingDir.js';
import { workdirDiagnosticContext, workdirDiagnosticErrorCode, workdirDiagnosticId, type WorkdirDiagnosticLogger } from '../workdirDiagnostics.js';

import {
  createHostSendFailure,
  HOST_STARTUP_ERROR_REASON, LOCAL_ACP_STARTUP_RETRY_GENERATION,
  type DesktopMakerSendResult,
  toCompatibleMakerSendResult,
  toDesktopSessionDispatchOutcome,
} from '../maker-host/send-outcome.js';
import { isCredentialModeSwitchBusyError } from '../maker-host/codex-credential-switch.js';
import { ProviderGroupUsageLimitError } from '../provider-group/failurePolicy.js';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare.js';
import { isUndeliveredResumeRefusal, withUndispatchedInput } from './sharedSessionResumeRecovery.js';
import type { SharedReconnectSendEvidence } from '../remote-agent/controller/proxyHandle.js';
import { isUndispatchedRemoteInput, RemoteAgentRemoteError } from '../remote-agent/controller/runClient.js';
import { effectiveRoutineLivePlanMode, routinePermissionSnapshot } from '../maker-host/routinePermission.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import {
  attachHandoffToUserMessage,
  extractPlainText,
  isPureControlSlashCommand,
  prependNoteToWireUserMessage,
  type HandoffWireMessage,
} from './agentHandoff.js';
import { isPlainShortText, isShortTextFollowup, type AcpMediaRecovery } from './contextOverflowRollover.js';
import { buildVoiceDictationInputNote, type MessageSourceDevice, type MessageSourceHostDevice } from '@cindy/maker-shared/message-source';
import { CONTINUE_AFTER_ERROR_PROMPT } from '@cindy/maker-shared/synthetic-trigger';
import { RuntimePluginControlError } from '../cindy-brain/runtimeControl.js';
import { appendRuntimePluginContext, runtimePluginInputText } from './runtimePlugins.js';
import {
  buildClientEnvironmentNote,
  shouldPrependMobileClientPromptNote,
  isDeviceInputSource,
  DEVICE_INPUT_ORIGIN, type DeviceInputOrigin,
} from './mobileClientPromptNote.js';
import { buildWireMessageSourceNote, readWireSourceDevice, readWireSourcePlugin } from './messageSourceNote.js';
import { buildCindyMakeTaskNote } from '../cindy-make/taskNote.js';
import { SIDE_CHAT_CONTEXT } from './sideChatContext.js';
import type { ClassicalReplyStyleId } from '@cindy/maker-shared/classical-reply';
import type { SupportedLocale } from '../../shared/locale.js';
import {
  buildUiLanguageErrorNote,
  turnClassicalStyleFromSendOpts,
  turnUiLanguageFromSendOpts,
} from './uiLanguageErrorNote.js';
import { prependPrivateChatContext, type PrivateChatContext } from './privateChatContext.js';
import { isSendToSessionLockHeldByCurrentCall, setSendToSessionLockStage } from './sendToSessionLock.js';

export const SESSION_ACTIVE_VERIFIED = Symbol('sessionActiveVerified');
const STARTED_WITH_SEND_LOCK = Symbol('startedWithSendLock');
import type { RepeatableWireNotes, WireNoteMemory } from './wireNoteMemory.js';
import {
  excludeDirectoryGrantConflicts,
  directoryGrantsForRuntime,
  extraDirsForRuntime,
  libraryExtraDirSlot,
  isLibraryExtraDirSlot,
  validateExtraDirs,
} from './extraDirsValidator.js';
import type { MakerSessionCreateOpts } from './sessionRequest.js';
import { getImMaker } from '../im/shared/runtimePorts.js';
import { createFeishuGroupTurnPermissionPolicy } from '../im/feishu/permissionPolicy.js';
import { createPeerInboxTurnPermissionPolicy, observePeerInboxReply } from '../peer-inbox/peerInboxTurn.js';
import {
  resolveExecutionActorFromTurnContext,
  resolveSharedTaskGuestTurnPermissionPolicy,
} from '../policy/executionPolicyBridgeCore.js';
import {
  canAttachSharedGuestMemoryPolicy,
  withBlockedSharedGuestMemory,
  withConfirmedSharedGuestMemory,
} from '../maker-host/sharedGuestMemoryGuard.js';
import { withSharedGuestTurn } from '../maker-host/sharedGuestTurnRegistry.js';
import {
  SHARED_MEMORY_SCRUB_BLOCKED_MESSAGE,
  SharedMemoryScrubBlockedError,
  noteSharedChannelSession,
  sharedNativeSessionNeedsAccountIndexScrub,
  sharedSessionCarriesAccountIndex,
} from '../im/shared/channelSessionLanes.js';
import { isSessionSharedTaskActive } from '../device-link/sharedTaskDispatch.js';
import { TELEGRAM_QUESTION_ORIGIN, activateTelegramQuestionReply, withTelegramQuestionPolicy, withImTurnPermissions } from './telegramQuestionReply.js';
import { channelReplyRequestFor, scheduledChannelReplyRequest, HOST_WAKE_ROUTE, channelTurnReservation, channelTurnSourceFor, type HostWakeRoute } from './channelTurnSignal.js';
import type { CindyLearnInvocationGrant } from '../learn-host/invocationGrant.js';
import {
  AUTO_REVIEW_DELEGATED_CONTINUATION,
  AUTO_REVIEW_INTERRUPTED_CONTINUATION,
  delegatedReceiptRejected,
  extractAutoReviewComposerQuotes,
  isUntrustedInputSource,
  readAutoReviewUserText,
  restoreAutoReviewUserIntent,
  restoreDelegatedAutoReviewIntent,
  restoreInterruptedContinuationScope,
  type AutoReviewHistory,
} from './autoReviewUserIntent.js';
import type { McpAppModelContext } from '../mcp-apps/host.js';
import { MCP_APP_MESSAGE_GUARD, type McpAppMessageGuard } from '../mcp-apps/message.js';
import { runTaskActionRequest } from './taskActionAuthorization.js';

type CreateOpts = MakerSessionCreateOpts;

export interface BootstrapDirectoryGrantDeps {
  preservePersistedGrants?: boolean;
  statDirectory?: (dir: string) => Promise<{ isDirectory(): boolean }>;
  realpathDirectory?: (dir: string) => Promise<string>;
  readPersistedWritableDirs(sessionId: string): Promise<string[]>;
  persistExistingSession(
    sessionId: string,
    patch: { extraDirs: string[]; writableDirs: string[] },
  ): Promise<void>;
}

function sameDirectoryList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

export async function prepareDirectoryGrantsForBootstrap(
  opts: CreateOpts,
  deps: BootstrapDirectoryGrantDeps,
): Promise<void> {
  const libraryRoot = opts.remoteHostId ? undefined : opts[LIBRARY_READ_ROOT];
  const runtimeDirs = opts.extraDirs ?? [];
  if (runtimeDirs.some((dir) => isLibraryExtraDirSlot(dir.trim()))) {
    throwIpcError('INVALID_PARAMS', 'extraDirs must not contain Host-owned library slots');
  }
  const libraryIndex = libraryRoot ? runtimeDirs.lastIndexOf(libraryRoot) : -1;
  const requestedExtraDirs = runtimeDirs.map((dir, index) =>
    index === libraryIndex ? libraryExtraDirSlot(dir) : dir);
  const requestedWritableDirs =
    typeof opts.id === 'string' && opts.id
      ? await deps.readPersistedWritableDirs(opts.id)
      : [];
  const extraValidation = await validateExtraDirs(requestedExtraDirs, opts.workingDir, deps.statDirectory);
  const writableValidation = await validateExtraDirs(requestedWritableDirs, opts.workingDir, deps.statDirectory);
  const extraDirs = extraValidation.valid;
  const writableDirs = await excludeDirectoryGrantConflicts(writableValidation.valid, extraDirsForRuntime(extraDirs), deps.realpathDirectory);

  if (opts.extraDirs !== undefined || extraDirs.length > 0) Object.assign(opts, directoryGrantsForRuntime(extraDirs));
  if (opts.writableDirs !== undefined || writableDirs.length > 0) opts.writableDirs = writableDirs;

  const changed =
    !sameDirectoryList(requestedExtraDirs, extraDirs) ||
    !sameDirectoryList(requestedWritableDirs, writableDirs);
  if (!changed || deps.preservePersistedGrants || opts.remoteHostId || typeof opts.id !== 'string' || !opts.id) return;

  await deps.persistExistingSession(opts.id, { extraDirs, writableDirs });
}

type IpcUserMessage =
  string | { type: 'user'; content: string | Array<{ type: string; [k: string]: unknown }> };


type MakerSendOptions = {
  [LOCAL_ACP_STARTUP_RETRY_GENERATION]?: number;
  readonly [QUEUED_MESSAGE_PROJECTION]?: QueuedMessageProjection;
  feishuGuestScope?: AgentInputQueuedMessage['feishuGuestScope'];
  peerInbox?: AgentInputQueuedMessage['peerInbox'];
  channelGuestInput?: AgentInputQueuedMessage['channelGuestInput'];
  [FEISHU_CARD_REPLY]?: AgentInputQueuedMessage['feishuCardReply'];
  directSessionRecovery?: AgentInputQueuedMessage['directSessionRecovery'];
  readonly [TELEGRAM_QUESTION_ORIGIN]?: import('@cindy/maker-core').SendOrigin;
  readonly [HOST_WAKE_ROUTE]?: HostWakeRoute;
  [STARTED_WITH_SEND_LOCK]?: boolean;
  onRuntimePreparation?: () => void;
  skipArchivedRestore?: boolean;
  [SESSION_ACTIVE_VERIFIED]?: true;
  reconnectRecovery?: {
    liveQuota?: CapturedLiveQuotaRecovery;
    retryLiveQuota?<T>(rejection: SharedLiveQuotaRejection, signal: AbortSignal, retry: () => Promise<T>): Promise<T>;
    canCapture?(session: object): boolean;
    onUndispatchedFailure?(): void;
    setReopenQuotaOfferCaptured?(captured: boolean): void;
    liveQuotaOnly?: true;
    reopenQuota?: true;
    signal: AbortSignal;
    schedulerRunSignal?: AbortSignal;
    isCurrent(): boolean;
    wasStopped?(): boolean;
  };
  onUndispatchedRetry?: () => void;
  readonly [MODEL_REQUEST_CONTROL]?: import('@cindy/maker-core').ModelRequestControl;
  readonly [PI_CACHE_RECOVERY_EXPECTATION]?: import('@cindy/maker-core').SendOptions[typeof PI_CACHE_RECOVERY_EXPECTATION];
  readonly [MCP_APP_MESSAGE_GUARD]?: McpAppMessageGuard;
  readonly [AUTO_REVIEW_DELEGATED_CONTINUATION]?: true;
  readonly [AUTO_REVIEW_INTERRUPTED_CONTINUATION]?: true;
  retryUserClientId?: string;
  userInitiatedRecovery?: boolean;
  deviceLinkRecovery?: true;
  cleanSafetyRebuild?: true | { retryClientId?: string; refusedTurnClientId?: string };
  toolsDisabled?: boolean;
  readonly [AUTO_REVIEW_SOURCE_CONTENT]?: UserMessage['content'];
  readonly [AUTO_REVIEW_USER_INTENT]?: AutoReviewUserIntent;
  readonly [REPORT_UNKNOWN_TURN_OUTCOME]?: true;
  readonly [INHERITED_CAPABILITY_SELECTION]?: string;
  readonly [MAIN_OWNED_SEND_CONTEXT]?: MainOwnedSendContext;
  readonly [ASYNC_QUESTION_ANSWER]?: true;
  readonly [SHARED_TASK_REPLAY_AUTHOR]?: AgentInputQueuedMessage['sharedTaskAuthor'];
  messageUuid?: string;
  userName?: string;
  throwOnStartFailure?: boolean;
  turnAttemptToken?: number;
  ackInterruptedTurnOnDispatch?: boolean;
  signal?: AbortSignal;
  onSchedulerRetryDispatching?: (turn: { sessionInstanceId: string; turnGeneration: number }) => (() => void) | undefined;
  onVendorTurnReserved?: (generation: number) => void;
  origin?: { kind: 'scheduler'; scheduleId: string; scheduleName: string; runId?: string };
  fromMobileClient?: boolean;
  [DEVICE_INPUT_ORIGIN]?: DeviceInputOrigin;
  uiLanguage?: string;
  classicalStyle?: string;
  fromDeviceLinkClient?: boolean;
  sourceDevice?: MessageSourceDevice;
  [QUEUED_TURN_BATCH]?: NonNullable<MakerSendOptions['persistUserMessage']>[];
  [QUEUED_TURN_BATCH_ATTEMPT]?: QueuedTurnBatchAttempt;
  persistUserMessage?: {
    [AUTO_REVIEW_SOURCE_CONTENT]?: string;
    [FORWARDED_REQUEST_RECEIPT]?: AgentInputQueuedMessage['autoReviewUserText'];
    botTaskCoordination?: AgentInputQueuedMessage['botTaskCoordination'];
    sharedTaskAuthor?: AgentInputQueuedMessage['sharedTaskAuthor'];
    silentInput?: unknown;
    sourcePlugin?: unknown;
    voiceDictation?: unknown;
    clientId?: unknown;
    content?: unknown;
    agentFacingWireContent?: unknown;
    sdkSessionId?: unknown;
    delivery?: unknown;
    shouldBroadcast?: unknown;
    onPersisting?: unknown;
    onPersisted?: unknown;
    onPersistFailed?: unknown;
    expectedClearBoundaryMs?: unknown;
    expectedInputGeneration?: unknown;
    autoResume?: unknown;
    automaticReplaySourceClientId?: string;
    handoffRetryClientId?: string;
    autoResumeInfo?: unknown;
    recoveryCheckpoint?: unknown;
    origin?: unknown;
  };
  expectedClearBoundaryMs?: unknown;
  expectedInputGeneration?: unknown;
};

function readTrustedDesktopQueueReceipt(
  persistUserMessage: MakerSendOptions['persistUserMessage'] | null,
): TrustedDesktopQueueOriginReceipt | undefined {
  if (!persistUserMessage || typeof persistUserMessage.origin !== 'object'
    || persistUserMessage.origin === null
    || (persistUserMessage.origin as { kind?: unknown }).kind !== 'desktop') return undefined;
  const value = (persistUserMessage.origin as Record<PropertyKey, unknown>)[TRUSTED_DESKTOP_QUEUE_ORIGIN];
  if (typeof value !== 'object' || value === null) return undefined;
  const receipt = value as Partial<TrustedDesktopQueueOriginReceipt>;
  return typeof receipt.clientId === 'string'
    && typeof receipt.persistedContent === 'string'
    && typeof receipt.text === 'string'
    ? receipt as TrustedDesktopQueueOriginReceipt
    : undefined;
}

function extractIpcUserMessageText(message: IpcUserMessage): string {
  return typeof message === 'string' ? extractPlainText(message) : extractPlainText(message.content);
}

function isClosingOrClosedSession(sess: MakerSendTransactionSession | null | undefined): boolean {
  if (!sess) return false;
  return sess.hasStartedClosing?.() === true || sess.getStatus?.() === 'closed';
}

function isSessionUnavailableError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  return code === 'SESSION_CLOSING' || code === 'SESSION_CLOSED' || code === 'SESSION_ERROR';
}

export interface MakerSendTransactionSession {
  readonly agentDeviceId?: string | null;
  readonly sdkSessionId?: string;
  revalidateCodexAccountReadRetry?: Session['revalidateCodexAccountReadRetry'];
  readonly capabilities?: Session['capabilities'];
  readonly stablePermissionModeState?: Session['stablePermissionModeState'];
  readonly stablePlanModeState?: Session['stablePlanModeState'];
  readonly sendToSessionHint?: AgentSendToSessionHint;
  readonly sendToSessionInitiatorId?: string;
  readSendToSessionHint?(): Promise<AgentSendToSessionHint | undefined>;
  readonly sessionReadHint?: AgentSessionReadHint;
  hostStartupPreferences?: CreateOpts['hostStartupPreferences'];
  id: string;
  instanceId: string;
  agentKind: EngineKind;
  readonly model?: string;
  workDir: string;
  remoteHostId: string | null;
  retryFailedRuntimeCapabilityCapture?(): void;
  getStatus?(): 'active' | 'aborting' | 'closed' | 'error';
  hasStartedClosing?(): boolean;
  codexThreadMayHaveRollout?: boolean;
  isTurnRunning(): boolean;
  hasPendingAsyncQuestions?(): boolean;
  hasAcceptedMcpServer?(name: string): boolean | undefined;
  getPluginEngineCommandNames?(): readonly string[];
  hasRecyclableProjectResourceDrift?(): boolean;
  send(message: UserMessage | string, opts?: SessionSendOptions): Promise<SessionSendResult>;
}

export interface MakerSendTransactionLog {
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
}

export interface CapturedSharedReconnectRecovery {
  commands?: SharedCommandHandoff;
  signal: AbortSignal;
  ownerSignal?: AbortSignal;
  isCurrent(): boolean;
  close(options: { signal: AbortSignal; reopenQuota: boolean }): Promise<boolean>;
  releaseBeforeWriteGuard?(): void;
  captureOffer<T>(send: () => Promise<T>, evidence?: SharedReconnectSendEvidence, replacement?: boolean): Promise<T>;
  takeOffer(error: unknown): (() => void) | undefined;
  dispose(): void;
}

export interface CapturedLiveQuotaRecovery {
  session: MakerSendTransactionSession;
  nativeId: string;
  recovery: CapturedSharedReconnectRecovery;
}

export interface MakerSendTransactionDeps {
  planOrcaRosterNote: PlanOrcaRosterNote;
  readDispatchRoute?(session: MakerSendTransactionSession, scheduled: boolean): import('@cindy/maker-shared/message-source').MessageDispatchRoute | undefined;
  onUserProviderDispatch?(sessionId: string): void;
  onManualPiDispatch?(sessionId: string): void;
  getResolvedMainLocale(): SupportedLocale | null;
  getMainClassicalStyle(): ClassicalReplyStyleId;
  readMcpAppModelContext(sessionId: string): Promise<McpAppModelContext>;
  prepareRuntimePrompt?(sessionId: string): Promise<void> | undefined;
  composeRuntimeContext?(sessionId: string, readText: () => string, signal?: AbortSignal): Promise<string> | undefined;
  prepareRuntimeTurn?(sessionId: string, message: unknown, signal?: AbortSignal,
    onPreparation?: () => void): Promise<{
    options?: Partial<SessionSendOptions>; failure?: DesktopMakerSendResult;
  }> | undefined;
  getSession(sessionId: string): MakerSendTransactionSession | undefined | null;
  closeSession(sessionId: string): Promise<void>;
  closeSessionIfCurrent(sessionId: string): Promise<void>;
  preflightBotRuntimeResources(opts: CreateOpts): Promise<void>;
  getSessionMeta(sessionId: string): Promise<{ title?: string } | null>;
  readAutoReviewHistory?(sessionId: string): Promise<AutoReviewHistory>;
  readScheduledPermissions?(sessionId: string): Promise<{ permissionMode: unknown; planModeEnabled: unknown } | null>;
  assertScheduledDispatchRoute?(sessionId: string): Promise<void>;
  ensureRemoteReadyForSessionStart(params: {
    session?: { agentKind: EngineKind; remoteHostId: string | null } | null;
    createOpts?: unknown;
  }): Promise<void>;
  checkWorkDirExists(
    sessionId: string,
    workingDir: string | undefined | null,
    agentKind: EngineKind | undefined,
    remoteHostId?: string | null,
    opts?: { suppressMissingBroadcast?: boolean; preferFallbackOnMissing?: boolean },
  ): Promise<boolean>;
  resolveRecoveredWorkingDir?(sessionId: string, workingDir: string): string;
  isPersistedWorktreeFallback?(workingDir: string): boolean;
  statDirectory(dir: string): Promise<{ isDirectory(): boolean }>;
  readSessionWorkingDirFromDb(sessionId: string): Promise<string | null>;
  readSessionWorkingDirState?(
    sessionId: string,
  ): Promise<{ exists: boolean; workingDir: string | null }>;
  isOrcaMcpHydrated(sessionId: string): boolean;
  buildCreateOptsWithStderr(opts: CreateOpts): CreateOpts;
  synthesizeOrcaVendorOptionsFromDb(sessionId: string, opts: CreateOpts): Promise<boolean>;
  readSessionExtraDirsFromDb(sessionId: string): Promise<string[]>;
  readSessionWritableDirsFromDb?(sessionId: string): Promise<string[]>;
  withRehydrateCloseSuppressed<T>(sessionId: string, fn: () => Promise<T>): Promise<T>;
  bootstrapSession(opts: CreateOpts, assertStartupCurrent?: () => void, recovery?: SharedReconnectRecovery): Promise<{
    session: MakerSendTransactionSession;
    didInjectOrcaInstructions: boolean;
    didInjectProjectContext: boolean;
  }>;
  captureSharedReconnectRecovery?(session: MakerSendTransactionSession, watchReclaimedPermissions?: true): CapturedSharedReconnectRecovery | undefined;
  onSharedReconnectClaimed?(sessionId: string, clientId: string): void;
  onSharedReconnectFailed?(sessionId: string, runId: string, error: unknown, stopped?: true): void;
  onSharedReconnectFinished?(sessionId: string, clientId: string): void;
  markOrcaRoleIfNeeded(
    sessionId: string,
    role: 'lead' | 'worker' | null | undefined,
  ): Promise<void>;
  broadcastSessionCreated(sessionId: string): void;
  prepareSendUserMessage(
    sessionId: string,
    message: unknown,
    replay?: typeof ACCEPTED_ATTACHMENT_REPLAY,
    peerDeviceId?: string,
  ): Promise<IpcUserMessage>;
  materializeDirectSendOssAttachments?: (
    sessionId: string,
    message: unknown,
    sendOpts: unknown,
    peerDeviceId?: string,
  ) => Promise<{
    message: unknown;
    sendOpts: unknown;
    replayFiles?: MaterializedAttachments;
    cleanupAfterAcceptance?: () => void;
    cleanupBeforeAcceptance?: () => void | Promise<void>;
    cleanupLocalMaterialization?: () => void | Promise<void>;
  }>;
  createDbMessage(
    sessionId: string,
    message: {
      clientId: string;
      role: 'user';
      content: unknown;
      agentMeta: Record<string, unknown>;
      createdAt?: number;
    },
    opts?: {
      shouldBroadcast?: () => boolean;
      expectedClearBoundaryMs?: number | null;
      ownReconnectRecoverySignal?: AbortSignal;
    },
  ): Promise<unknown>;
  captureCindyLearnInvocation?: (
    session: MakerSendTransactionSession,
    persistedContent: unknown,
    dispatchedText: string,
  ) => Promise<CindyLearnInvocationGrant | null>;
  rewindPersistedUserMessageAfterClear?: (sessionId: string, clientId: string) => Promise<void>;
  isClearBoundaryCurrent?: (
    sessionId: string,
    expected: number | null,
    expectedGeneration?: number,
  ) => boolean;
  linkPiUserEntry?(sessionId: string, clientId: string, piEntryId: string): Promise<boolean | void>;
  readPiUserEntry?(sessionId: string, clientId: string): Promise<string | undefined>;
  beforeDispatchDirectUserTurn?: (sessionId: string, signal?: AbortSignal) => void | Promise<void>;
  prepareProductTurn?: (sessionId: string) => (() => void) | undefined;
  assertBeforeVendorDispatch?: (sessionId: string, sendOpts: unknown, scheduled: boolean) => void;
  onProviderDispatch?: (sessionId: string) => void;
  onProviderDispatchRejected?: (sessionId: string, message?: string) => void;
  beforeProviderStart?: (sessionId: string, sendOpts: unknown) => Promise<void>;
  assertQuotaContinuation?: (sessionId: string, sendOpts: unknown) => Promise<void>;
  onUndispatchedDirectUserTurn?: (sessionId: string) => void;
  ackInterruptedTurnDispatched?: (sessionId: string, endedAt: number) => void | Promise<void>;
  previewUserPrompt?(
    session: { id: string; agentKind?: unknown; workDir?: unknown; workspaceKind?: unknown },
    content: unknown,
    options: { source: string; clientId?: string; origin?: MakerSendOptions['origin'] },
  ): void;
  dispatchUserPromptPreview?(sessionId: string, clientId: string | undefined): void;
  commitUserPromptPreview?(sessionId: string, clientId: string | undefined): void;
  rollbackUserPromptPreview?(sessionId: string, clientId: string | undefined, source: string): void;
  isSessionRunningError(err: unknown): boolean;
  reconcileCreateOptsWithDb?(sessionId: string, createOpts: CreateOpts): Promise<void>;
  applyPendingAgentSwitch?(sessionId: string, options?: {
    signal?: AbortSignal;
    scheduled?: boolean;
    clientId?: string;
    nextInputChars?: number;
    hasImages?: boolean;
    autoResume?: boolean;
    retryClientId?: string;
    cleanSafetyRebuild?: {
      retryClientId?: string;
      refusedTurnClientId?: string;
      onlyIfTrailingRefusal?: boolean;
    };
  }): Promise<void>;
  prepareMissingAcpSession?(
    sessionId: string, assertCurrent: () => void, signal: AbortSignal | undefined,
    retry: { userClientId: string; onHandoff(full: string, forRetry: string): void;
      missingAcp: { sdkSessionId: string; providerId: string } },
  ): Promise<void>;
  prepareCleanSafetyRebuild?(sessionId: string, options?: {
    retryClientId?: string;
    refusedTurnClientId?: string;
    onlyIfTrailingRefusal?: boolean;
    signal?: AbortSignal;
  }): Promise<boolean | void>;
  onModelDispatched?(sessionId: string, clientId: string): void;
  prepareUnhealthySession?(
    sessionId: string,
    retry?: { userClientId: string; onHandoff(full: string, forRetry: string): void },
    freshInputClientId?: string,
    userInitiatedRecovery?: boolean,
    acpMediaRecovery?: AcpMediaRecovery,
    codexPlainTextFollowup?: true,
  ): Promise<boolean | void>;
  prepareExternalInput?(sessionId: string): Promise<void>;
  restoreArchivedSessionForSend?(sessionId: string): Promise<void>;
  assertSessionActiveForSend?(sessionId: string): Promise<void>;
  promoteProjectQuery?(sessionId: string, signal?: AbortSignal, requestedDir?: string): Promise<string | undefined>;
  peekPendingHandoff?(sessionId: string, retryClientId?: string): Promise<string | null>;
  consumePendingHandoff?(sessionId: string): void;
  peekWorkingDirectoryRecoveryNote?(sessionId: string, workingDir: string): string | null;
  readWorkingDirectoryRecoveryCreateOpts(sessionId: string): Promise<CreateOpts>;
  consumeWorkingDirectoryRecoveryNote?(sessionId: string, note: string): void;
  peekPlanReconcileNote?(sessionId: string): Promise<{
    note: string;
    sealedTurnId?: string;
  } | null>;
  consumeSealedPlanReconcileNote?(sessionId: string, turnId: string): void | Promise<void>;
  peekGoalInactiveNote?(sessionId: string): Promise<string | null>;
  isMobileClientInvoke?(): boolean;
  readHostDeviceIdentity?(): MessageSourceHostDevice;
  readTaskSource?(sessionId: string): Promise<string | null>;
  readReplyQuoteNote?(sessionId: string, persistedContent: string | undefined): Promise<PrivateChatContext | null>;
  readBotThreadNote?(sessionId: string): Promise<PrivateChatContext | null>;
  readInputHandoffOwnerNote?(sessionId: string): string | null;
  inputHandoffOwnerNoteDelivered?(sessionId: string): void;
  planRepeatableWireNotes?(
    sessionId: string,
    notes: RepeatableWireNotes,
    opts: { force: boolean; confirmedLocal?: boolean },
  ): ReturnType<WireNoteMemory['reserve']>;
  log: MakerSendTransactionLog;
  workdirDiagnostics?: WorkdirDiagnosticLogger;
}

export interface MakerSendTransaction {
  sendToAgentAccepted(
    sessionId: unknown,
    message: unknown,
    createOpts?: unknown,
    sendOpts?: unknown,
  ): Promise<DesktopMakerSendResult>;
  preparePiSkillRuntime(
    sessionId: string, workingDir: string, preferences: Pick<CreateOpts, 'userPrompt' | 'makerMemoryEnabled'>,
    assertStartupCurrent?: () => void,
  ): Promise<void>;
  prewarmSession(sessionId: string, createOpts: CreateOpts): Promise<boolean>;
  hydrateActiveOrcaSession(sessionId: string, createOpts: CreateOpts): Promise<boolean>;
}

export function liveSharedNativeId(session: Pick<MakerSendTransactionSession,
  'agentKind' | 'agentDeviceId' | 'remoteHostId' | 'sdkSessionId'>): string | undefined {
  const id = session.sdkSessionId;
  return !session.remoteHostId
    && isProviderShareAgentDeviceId(session.agentDeviceId) && id && id !== '<pending>' && id !== '<failed>'
    ? id : undefined;
}

export function liveSharedClaudeNativeId(session: Pick<MakerSendTransactionSession,
  'agentKind' | 'agentDeviceId' | 'remoteHostId' | 'sdkSessionId'>): string | undefined {
  return session.agentKind === 'claude-code' ? liveSharedNativeId(session) : undefined;
}

export function isSubscriptionAccountUnavailableError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const info = (error as { info?: { code?: unknown; message?: unknown } }).info;
  if (info && typeof info === 'object') {
    if (info.code === 'SUBSCRIPTION_ACCOUNT_UNAVAILABLE') return true;
    if (typeof info.message === 'string' && info.message.startsWith('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE]')) return true;
  }
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    if (code === 'SUBSCRIPTION_ACCOUNT_UNAVAILABLE') return true;
    if (error.message.startsWith('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE]')) return true;
    if (error.cause !== undefined && error.cause !== error) return isSubscriptionAccountUnavailableError(error.cause);
  }
  return false;
}

type ResolveSessionResult =
  | { kind: 'session'; session: MakerSendTransactionSession }
  | { kind: 'failure'; result: DesktopMakerSendResult; missingAcpGeneration?: number };

export interface SharedReconnectRecovery {
  commands?: SharedCommandHandoff;
  error: unknown;
  clientId: string;
  shareDeviceId: string;
  expectedClearBoundaryMs?: number | null;
  signal?: AbortSignal;
  runtimeContext?: string;
  onReplacementSession(session: MakerSendTransactionSession): void;
  onScheduledModesChanged(): void;
  onDispatching(): void;
  onDispatched?(): void;
  observeSend?: {
    evidence: SharedReconnectSendEvidence;
    run<T>(send: () => Promise<T>): Promise<T>;
  };
  offer?(): void;
  liveQuotaNativeId?: string;
  reopenQuotaNativeId?: string;
  assertQuotaReopenOffer?(token: string | undefined): void;
  undispatchedClientIds?: ReadonlySet<string>;
  assertCurrent(): void;
}

function readPersistUserMessageOption(sendOpts: MakerSendOptions): {
  [AUTO_REVIEW_SOURCE_CONTENT]?: string;
  [FORWARDED_REQUEST_RECEIPT]?: AgentInputQueuedMessage['autoReviewUserText'];
  botTaskCoordination?: AgentInputQueuedMessage['botTaskCoordination'];
  sharedTaskAuthor?: AgentInputQueuedMessage['sharedTaskAuthor'];
  silentInput?: true;
  sourcePlugin?: AgentInputQueuedMessage['sourcePlugin'];
  voiceDictation?: true;
  clientId: string;
  content: unknown;
  agentFacingWireContent?: IpcUserMessage;
  sdkSessionId?: string;
  delivery?: 'turn' | 'steer';
  autoResume?: boolean;
  autoResumeInfo?: Record<string, unknown>;
  recoveryCheckpoint?: Record<string, unknown>;
  origin?: Record<string, unknown>;
  shouldBroadcast?: () => boolean;
  onPersisting?: () => void;
  onPersisted?: OnInputPersisted;
  onPersistFailed?: () => void;
  expectedClearBoundaryMs?: number | null;
  expectedInputGeneration?: number;
} | null {
  const persist = sendOpts.persistUserMessage;
  if (!persist || typeof persist.clientId !== 'string') return null;
  const sourcePlugin = readWireSourcePlugin(persist.sourcePlugin);
  return {
    ...(Object.hasOwn(persist, AUTO_REVIEW_SOURCE_CONTENT) ? { [AUTO_REVIEW_SOURCE_CONTENT]: typeof persist[AUTO_REVIEW_SOURCE_CONTENT] === 'string' ? persist[AUTO_REVIEW_SOURCE_CONTENT] : undefined } : {}),
    ...(persist[FORWARDED_REQUEST_RECEIPT] && typeof persist[FORWARDED_REQUEST_RECEIPT] === 'object' ? { [FORWARDED_REQUEST_RECEIPT]: persist[FORWARDED_REQUEST_RECEIPT] } : {}),
    ...(persist.botTaskCoordination ? { botTaskCoordination: persist.botTaskCoordination } : {}),
    ...(persist.sharedTaskAuthor ? { sharedTaskAuthor: persist.sharedTaskAuthor } : {}),
    ...(persist.silentInput === true ? { silentInput: true as const } : {}),
    ...(sourcePlugin ? { sourcePlugin } : {}),
    ...(persist.voiceDictation === true ? { voiceDictation: true as const } : {}),
    clientId: persist.clientId,
    content: persist.content,
    ...(persist.agentFacingWireContent && typeof persist.agentFacingWireContent === 'object'
      ? { agentFacingWireContent: persist.agentFacingWireContent as IpcUserMessage }
      : {}),
    ...(typeof persist.sdkSessionId === 'string' ? { sdkSessionId: persist.sdkSessionId } : {}),
    ...(persist.autoResume === true ? { autoResume: true as const } : {}),
    ...(persist.autoResumeInfo && typeof persist.autoResumeInfo === 'object'
      ? { autoResumeInfo: persist.autoResumeInfo as Record<string, unknown> }
      : {}),
    ...(persist.recoveryCheckpoint && typeof persist.recoveryCheckpoint === 'object'
      ? { recoveryCheckpoint: persist.recoveryCheckpoint as Record<string, unknown> }
      : {}),
    ...(persist.origin && typeof persist.origin === 'object' && !Array.isArray(persist.origin)
      ? { origin: persist.origin as Record<string, unknown> }
      : {}),
    ...(persist.delivery === 'turn' || persist.delivery === 'steer'
      ? { delivery: persist.delivery }
      : {}),
    ...(typeof persist.shouldBroadcast === 'function'
      ? { shouldBroadcast: persist.shouldBroadcast as () => boolean }
      : {}),
    ...(typeof persist.onPersisting === 'function'
      ? { onPersisting: persist.onPersisting as () => void }
      : {}),
    ...(typeof persist.onPersisted === 'function'
      ? { onPersisted: persist.onPersisted as OnInputPersisted }
      : {}),
    ...(typeof persist.onPersistFailed === 'function'
      ? { onPersistFailed: persist.onPersistFailed as () => void }
      : {}),
    ...(persist.expectedClearBoundaryMs === null ||
    (typeof persist.expectedClearBoundaryMs === 'number' &&
      Number.isFinite(persist.expectedClearBoundaryMs) &&
      persist.expectedClearBoundaryMs >= 0)
      ? { expectedClearBoundaryMs: persist.expectedClearBoundaryMs as number | null }
      : {}),
    ...(typeof persist.expectedInputGeneration === 'number' &&
    Number.isSafeInteger(persist.expectedInputGeneration) &&
    persist.expectedInputGeneration >= 0
      ? { expectedInputGeneration: persist.expectedInputGeneration }
      : {}),
  };
}

function mergeAutoReviewQuotedMessages(
  existing: readonly AutoReviewQuotedMessage[] | undefined,
  added: readonly AutoReviewQuotedMessage[],
): AutoReviewQuotedMessage[] {
  const merged: AutoReviewQuotedMessage[] = [];
  const seen = new Set<string>();
  for (const quote of [...(existing ?? []), ...added]) {
    const key = quote.text.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    merged.push(quote);
  }
  return merged;
}

function extractDesktopAutoReviewReferences(
  normalized: IpcUserMessage,
  persistContent: unknown,
  includeAttachmentCounts: boolean,
  quotedMessages: readonly AutoReviewQuotedMessage[] = [],
): AutoReviewUserReferences | undefined {
  let images = 0;
  let files = 0;
  const readOnlyAttachmentPaths: string[] = [];
  if (typeof normalized === 'object' && normalized !== null && Array.isArray(normalized.content)) {
    for (const block of normalized.content) {
      if (!block || typeof block !== 'object') continue;
      const record = block as Record<string, unknown>;
      if (record.type !== 'image' && record.type !== 'file') continue;
      if (record.type === 'image') images += 1;
      else files += 1;
      if (typeof record.path === 'string' && record.path.length > 0) {
        readOnlyAttachmentPaths.push(record.path);
      }
    }
  }
  if (includeAttachmentCounts && images === 0 && files === 0 && persistContent !== undefined) {
    let parsed: unknown = persistContent;
    if (typeof parsed === 'string' && parsed.trimStart().startsWith('{')) {
      try {
        parsed = JSON.parse(parsed);
      } catch {
        parsed = null;
      }
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      if (Array.isArray(record.images)) images = record.images.length;
      if (Array.isArray(record.files)) files = record.files.length;
    }
  }
  return projectAutoReviewUserReferences({
    ...(includeAttachmentCounts ? { attachments: { images, files } } : {}),
    ...(quotedMessages.length > 0 ? { quotedMessages } : {}),
    ...(readOnlyAttachmentPaths.length > 0 ? { readOnlyAttachmentPaths } : {}),
  });
}

function readDesktopQueueSendContext(
  persistUserMessage: ReturnType<typeof readPersistUserMessageOption>,
  so: MakerSendOptions,
): MainOwnedSendContext | undefined {
  const trustedDesktopQueueReceipt = readTrustedDesktopQueueReceipt(persistUserMessage);
  return trustedDesktopQueueReceipt !== undefined &&
    trustedDesktopQueueReceipt.clientId === persistUserMessage?.clientId &&
    trustedDesktopQueueReceipt.persistedContent === persistUserMessage?.content &&
    persistUserMessage.agentFacingWireContent !== undefined &&
    extractIpcUserMessageText(persistUserMessage.agentFacingWireContent) === trustedDesktopQueueReceipt.text &&
    !containsManagedAttachment(persistUserMessage?.content) &&
    !containsManagedAttachment(persistUserMessage.agentFacingWireContent) &&
    !persistUserMessage?.autoResume &&
    !so.origin &&
    !so.fromMobileClient
      ? { origin: { kind: 'desktop' as const }, rawChannelText: trustedDesktopQueueReceipt.text }
      : undefined;
}

function normalizeExpectedClearBoundary(value: unknown): number | null | undefined {
  if (value === null) return null;
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  return undefined;
}

function normalizeExpectedInputGeneration(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return undefined;
  return value;
}

export function containsManagedAttachment(value: unknown): boolean {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return false;
    try {
      return containsManagedAttachment(JSON.parse(trimmed) as unknown);
    } catch {
      return false;
    }
  }
  if (Array.isArray(value)) {
    return value.some((item) => {
      if (typeof item !== 'object' || item === null) return false;
      const block = item as Record<string, unknown>;
      return (
        block.type === 'image' || block.type === 'file' || containsManagedAttachment(block.content)
      );
    });
  }
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    (Array.isArray(record.images) && record.images.length > 0) ||
    (Array.isArray(record.files) && record.files.length > 0) ||
    containsManagedAttachment(record.content)
  );
}

function supersededAcpRetry() {
  return toCompatibleMakerSendResult(createHostSendFailure('LAZY_CREATE_FAILED', 'Session route changed before ACP startup retry'));
}

function byokRelayRevokedStartup(error: unknown, code: 'LAZY_CREATE_FAILED' | 'REHYDRATE_FAILED') {
  if (!(error instanceof AgentStartupStoppedError) && !(error instanceof AgentStartupCleanupPendingError)) return;
  const cause = error.cause;
  if (cause instanceof AcpConnectionClosedError && cause.info.hostStopReason === 'byok-model-relay-revoked') {
    const outcome = createHostSendFailure(code, cause.message);
    Object.defineProperty(outcome, HOST_STARTUP_ERROR_REASON, { value: byokModelRelayErrorReason(cause.info.byokBindingRemoved) });
    return toCompatibleMakerSendResult(outcome);
  }
}

function actionRequiredStartup(error: unknown, code: 'LAZY_CREATE_FAILED' | 'REHYDRATE_FAILED') {
  const cause = error instanceof AgentStartupStoppedError
    || error instanceof AgentStartupCleanupPendingError
    || error instanceof AgentStartupResourcesReleasedError ? error.cause : error;
  if (!(cause instanceof AcpActionRequiredError)) return undefined;
  const { action, userMessages, userMessage } = cause.actionRequired;
  return toCompatibleMakerSendResult(createHostSendFailure(code, userMessage, {
    startupAdmission: 'no-automatic-replay',
    actionRequired: { ...(action ? { action } : {}), ...(userMessages ? { userMessages } : {}) },
  }));
}

function startupFailureMessage(error: unknown, fallback: string): string {
  if (error instanceof PluginEngineAccountModelUnavailableError) {
    return `[MODEL_SELECTION_UNAVAILABLE] ${error.message}`;
  }
  if (error instanceof DeviceLinkError) {
    if (error.code === 'CHANNEL_NOT_ALLOWED' || remoteAgentLinkGuidanceCode(error.code)) {
      return remoteAgentLinkError(error).message;
    }
    return error.message.startsWith(`[${error.code}]`) ? error.message : `[${error.code}] ${error.message}`;
  }
  return error instanceof Error ? error.message : fallback;
}

function codexAccountReadDeferredSendResult(code: 'LAZY_CREATE_FAILED' | 'REHYDRATE_FAILED', error: CodexAccountReadDeferred) {
  const outcome = createHostSendFailure(code, error.message, { accountReadRetryAt: error.retryAt });
  if (error.identity) codexAccountReadRetryIdentities.set(outcome, error.identity);
  return toCompatibleMakerSendResult(outcome);
}

function startupAdmissionForError(error: unknown) {
  if (error instanceof AgentStartupCleanupPendingError) return 'no-automatic-replay';
  const cause = error instanceof AgentStartupStoppedError || error instanceof AgentStartupResourcesReleasedError ? error.cause : error;
  const rejection = codexThreadStartupRejection(cause);
  if (rejection) return rejection === 'model-not-found' && error instanceof AgentStartupStoppedError
    ? 'model-not-found' : 'no-automatic-replay';
  if (!(error instanceof AgentStartupStoppedError) || !(error.cause instanceof Error)) return;
  if (error.cause.message.startsWith('[SUBSCRIPTION_ACCOUNT_LIMITED]')) return 'subscription-account-limited';
  if (error.cause.message.startsWith('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE]')) return 'subscription-account-unavailable';
}

function extractWireTextForSessionRefCheck(message: HandoffWireMessage): string {
  if (typeof message === 'string') return message;
  if (typeof message.content === 'string') return message.content;
  if (!Array.isArray(message.content)) return '';
  return message.content
    .filter((block): block is { type: 'text'; text: string } => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

export function attachSessionReferenceReadNoteToWireMessage(
  message: HandoffWireMessage,
  opts: { sessionReadHint?: AgentSessionReadHint; disabled?: boolean },
): HandoffWireMessage {
  if (opts.disabled || !opts.sessionReadHint) return message;
  const note = buildLateSessionReferenceReadNote(extractWireTextForSessionRefCheck(message), opts.sessionReadHint);
  return note
    ? appendNoteToMakerUserMessage(message as AgentInputMakerMessage, note) as HandoffWireMessage
    : message;
}

export function createMakerSendTransaction(deps: MakerSendTransactionDeps): MakerSendTransaction {
  async function loadExtraDirsIfNeeded(
    sessionId: string,
    opts: CreateOpts,
    source: 'lazy-create' | 'active-session-rehydrate',
  ): Promise<void> {
    if (opts.extraDirs === undefined) {
      try {
        const row = await deps.readSessionExtraDirsFromDb(sessionId);
        if (row.length > 0) {
          Object.assign(opts, directoryGrantsForRuntime(row));
        }
      } catch (err) {
        deps.log.warn(`${source}: read extra_dirs from DB failed (non-fatal)`, {
          sessionId,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (opts.writableDirs === undefined) {
      try {
        const row = (await deps.readSessionWritableDirsFromDb?.(sessionId)) ?? [];
        if (row.length > 0) opts.writableDirs = row;
      } catch (err) {
        deps.log.warn(`${source}: read writable_dirs from DB failed (non-fatal)`, {
          sessionId,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  async function ensureWorkDirWithDbFallback(
    sessionId: string,
    createOpts: CreateOpts,
    opts?: { preferDbWorkingDir?: boolean; preferFallbackOnMissing?: boolean },
  ): Promise<boolean> {
    const dbDir = await deps.readSessionWorkingDirFromDb(sessionId).catch((error) => {
      deps.workdirDiagnostics?.warn('workdir DB lookup failed', {
        ...workdirDiagnosticContext(sessionId, createOpts.workingDir), source: 'bootstrap',
        code: workdirDiagnosticErrorCode(error),
      });
      return null;
    });
    if (
      opts?.preferDbWorkingDir &&
      !dbDir &&
      !createOpts.remoteHostId &&
      createOpts.workingDir &&
      deps.readSessionWorkingDirState
    ) {
      const state = await deps.readSessionWorkingDirState(sessionId).catch(() => null);
      if (state?.exists) {
        deps.log.warn('send: lazy-create dropped stale caller workingDir because DB row has none', {
          sessionId,
          staleWorkingDir: createOpts.workingDir,
        });
        return false;
      }
    }
    if (!createOpts.remoteHostId && createOpts.workingDir &&
      deps.isPersistedWorktreeFallback?.(createOpts.workingDir)) {
      if (!dbDir) return false;
      createOpts.workingDir = dbDir;
    }
    if (opts?.preferDbWorkingDir && dbDir && dbDir !== createOpts.workingDir) {
      const adopted = createOpts.remoteHostId
        ? dbDir
        : deps.resolveRecoveredWorkingDir?.(sessionId, dbDir) ?? dbDir;
      if (adopted !== createOpts.workingDir) {
        deps.log.info('send: lazy-create adopted DB working_dir over stale caller snapshot', {
          sessionId,
          staleWorkingDir: createOpts.workingDir,
          workingDir: adopted,
        });
        createOpts.workingDir = adopted;
      }
    }
    const fallbackDir = dbDir && dbDir !== createOpts.workingDir ? dbDir : null;
    if (fallbackDir) deps.workdirDiagnostics?.info('workdir DB fallback candidate', {
      ...workdirDiagnosticContext(sessionId, createOpts.workingDir), source: 'bootstrap',
      dbDirectoryRef: workdirDiagnosticId(fallbackDir),
      sameNormalizedDirectory: normalizeWorkingDirForStorage(fallbackDir) === normalizeWorkingDirForStorage(createOpts.workingDir),
    });
    const preferFallbackOnMissing = opts?.preferFallbackOnMissing === true;
    const primaryCheckOpts = fallbackDir
      ? {
          suppressMissingBroadcast: true,
          ...(preferFallbackOnMissing ? { preferFallbackOnMissing: true } : {}),
        }
      : preferFallbackOnMissing
        ? { preferFallbackOnMissing: true }
        : undefined;
    const ok = primaryCheckOpts
      ? await deps.checkWorkDirExists(
          sessionId,
          createOpts.workingDir,
          createOpts.agentKind,
          createOpts.remoteHostId,
          primaryCheckOpts,
        )
      : await deps.checkWorkDirExists(
          sessionId,
          createOpts.workingDir,
          createOpts.agentKind,
          createOpts.remoteHostId,
        );
    if (ok) {
      if (!createOpts.remoteHostId && createOpts.workingDir) {
        createOpts.workingDir = deps.resolveRecoveredWorkingDir?.(sessionId, createOpts.workingDir) ?? createOpts.workingDir;
      }
      return true;
    }
    if (!fallbackDir) return false;
    const okDb = preferFallbackOnMissing
      ? await deps.checkWorkDirExists(
          sessionId,
          fallbackDir,
          createOpts.agentKind,
          createOpts.remoteHostId,
          { preferFallbackOnMissing: true },
        )
      : await deps.checkWorkDirExists(
          sessionId,
          fallbackDir,
          createOpts.agentKind,
          createOpts.remoteHostId,
        );
    if (!okDb) return false;
    deps.log.info('send: adopted DB working_dir over stale caller createOpts', {
      sessionId,
      staleWorkingDir: createOpts.workingDir,
      workingDir: fallbackDir,
    });
    createOpts.workingDir = createOpts.remoteHostId ? fallbackDir :
      deps.resolveRecoveredWorkingDir?.(sessionId, fallbackDir) ?? fallbackDir;
    return true;
  }

  async function isUsablePersistedWorkingDir(
    sessionId: string,
    workingDir: string,
    agentKind: EngineKind,
    remoteHostId: string | null | undefined,
  ): Promise<boolean> {
    const resolved = deps.resolveRecoveredWorkingDir?.(sessionId, workingDir) ?? workingDir;
    if (resolved !== workingDir) return false;
    const normalized = normalizeWorkingDirForStorage(workingDir) ?? workingDir;
    if (getManagedWorktreeBasePath(normalized) !== null) {
      return deps.checkWorkDirExists(sessionId, workingDir, agentKind, remoteHostId, {
        suppressMissingBroadcast: true,
      });
    }
    try {
      return (await deps.statDirectory(workingDir)).isDirectory();
    } catch {
      return false;
    }
  }

  function checkSharedNativeResume(sessionId: string, opts: CreateOpts): Extract<ResolveSessionResult, { kind: 'failure' }> | undefined {
    if (sharedNativeSessionNeedsAccountIndexScrub(sessionId, {
      agentKind: opts.agentKind,
      sdkSessionId: opts.resumeSessionId,
      remoteHostId: opts.remoteHostId,
    }, isSessionSharedTaskActive(sessionId))) {
      return {
        kind: 'failure',
        result: toCompatibleMakerSendResult(
          createHostSendFailure('SEND_FAILED', SHARED_MEMORY_SCRUB_BLOCKED_MESSAGE),
        ),
      };
    }
  }

  async function rehydrateActiveSession(
    sessionId: string,
    createOpts: CreateOpts,
    fromDeviceLinkClient: boolean,
    reason: 'orca' | 'workdir' = 'orca',
    preferFallbackOnMissing = false,
  ): Promise<ResolveSessionResult> {
    const okRehydrate = await ensureWorkDirWithDbFallback(
      sessionId,
      createOpts,
      preferFallbackOnMissing ? { preferFallbackOnMissing: true } : undefined,
    );
    if (!okRehydrate) {
      return {
        kind: 'failure',
        result: toCompatibleMakerSendResult(
          createHostSendFailure(
            'WORKDIR_MISSING',
            `working directory is missing for session ${sessionId}`,
          ),
        ),
      };
    }
    await loadExtraDirsIfNeeded(sessionId, createOpts, 'active-session-rehydrate');
    try {
      if (reason === 'workdir') {
        await deps.synthesizeOrcaVendorOptionsFromDb(sessionId, createOpts);
      }
      await deps.reconcileCreateOptsWithDb?.(sessionId, createOpts);
      if (reason === 'workdir') await deps.preflightBotRuntimeResources(createOpts);
      else createOpts = deps.buildCreateOptsWithStderr(createOpts);
      if (
        fromDeviceLinkClient &&
        createOpts.agentKind === 'codex' &&
        createOpts.orcaRole === 'lead' &&
        createOpts.resumeSessionId &&
        oldSessionCodexThreadMayHaveRollout(deps.getSession(sessionId)) === false
      ) {
        createOpts.resumeSessionId = undefined;
        deps.log.info('send: fresh remote Codex Lead rehydrate starts a new thread', {
          evidence: 'no-provider-turn-accepted',
        });
      }
      const blocked = checkSharedNativeResume(sessionId, createOpts);
      if (blocked) return blocked;
      setSendToSessionLockStage(sessionId, 'rehydrate-active-session');
      const session = await deps.withRehydrateCloseSuppressed(sessionId, async () => {
        await deps.closeSession(sessionId);
        createOpts.preserveStartupStoppedError = true;
        const {
          session: newSess,
          didInjectOrcaInstructions,
          didInjectProjectContext,
        } = await runTaskActionRequest(() => deps.bootstrapSession(createOpts));
        await deps.markOrcaRoleIfNeeded(newSess.id, createOpts.orcaRole);
        deps.log.info('send: rehydrate active session', {
          sessionId,
          reason,
          agentKind: createOpts.agentKind,
          usedOrcaInstructions: didInjectOrcaInstructions,
          usedProjectContext: didInjectProjectContext,
          extraDirsCount: createOpts.extraDirs?.length ?? 0,
        });
        return newSess;
      });
      return { kind: 'session', session };
    } catch (startupError) {
      const actionRequired = actionRequiredStartup(startupError, 'REHYDRATE_FAILED');
      if (actionRequired) return { kind: 'failure', result: actionRequired };
      const revoked = byokRelayRevokedStartup(startupError, 'REHYDRATE_FAILED');
      if (revoked) return { kind: 'failure', result: revoked };
      const err = startupError instanceof AgentStartupStoppedError ? startupError.cause : startupError;
      if (startupError instanceof AgentStartupStoppedError && err instanceof CodexAccountReadDeferred) {
        return { kind: 'failure', result: codexAccountReadDeferredSendResult('REHYDRATE_FAILED', err) };
      }
      const admission = startupAdmissionForError(startupError);
      if (admission && err instanceof Error) {
        return { kind: 'failure', result: toCompatibleMakerSendResult(
          createHostSendFailure('REHYDRATE_FAILED', err.message, { startupAdmission: admission }),
        ) };
      }
      if (err instanceof ProviderGroupUsageLimitError) throw err;
      if (isCredentialModeSwitchBusyError(err)) {
        return {
          kind: 'failure',
          result: toCompatibleMakerSendResult(
            createHostSendFailure('CREDENTIAL_SWITCH_BUSY', err.message, {
              busySessionIds: err.sessionIds,
            }),
          ),
        };
      }
      if (err instanceof CodexResumePreparationBlockedError) {
        deps.log.warn('send: Codex resume preparation blocked during rehydrate', {
          sessionId,
          error: err.message,
        });
        return {
          kind: 'failure',
          result: toCompatibleMakerSendResult(
            createHostSendFailure('REHYDRATE_FAILED', CODEX_RESUME_NOT_READY_WIRE_MESSAGE),
          ),
        };
      }
      const replayScope = readStartupReplayScope(startupError);
      return {
        kind: 'failure',
        result: toCompatibleMakerSendResult(
          createHostSendFailure(
            'REHYDRATE_FAILED',
            startupFailureMessage(err, 'rehydrate failed'),
            replayScope ? { startupReplayScope: replayScope } : undefined,
          ),
        ),
      };
    }
  }

  function oldSessionCodexThreadMayHaveRollout(
    session: MakerSendTransactionSession | null | undefined,
  ): boolean | undefined {
    return session?.codexThreadMayHaveRollout;
  }

  async function hydrateActiveOrcaSessionIfNeeded(
    sess: MakerSendTransactionSession,
    createOpts: CreateOpts,
    fromDeviceLinkClient: boolean,
    preferFallbackOnMissing = false,
  ): Promise<ResolveSessionResult | null> {
    const sessionId = sess.id;
    if (deps.isOrcaMcpHydrated(sessionId)) return null;
    const startupPreferences = Object.fromEntries(
      Object.entries(sess.hostStartupPreferences ?? {})
        .filter(([key]) => createOpts[key as keyof typeof createOpts] === undefined),
    );
    const co: CreateOpts = { ...createOpts, ...startupPreferences, id: sessionId };
    const shouldHydrateOrcaMcp = await deps.synthesizeOrcaVendorOptionsFromDb(sessionId, co);
    if (!shouldHydrateOrcaMcp) return null;
    if (sess.isTurnRunning()) {
      deps.log.warn('send: active Orca session needs MCP rehydrate but turn is running', {
        sessionId,
      });
      return null;
    }
    if (sess.hasPendingAsyncQuestions?.()) {
      deps.log.warn('send: active Orca session needs MCP rehydrate but async questions are pending', {
        sessionId,
      });
      return null;
    }
    return rehydrateActiveSession(sessionId, co, fromDeviceLinkClient, 'orca', preferFallbackOnMissing);
  }

  async function lazyCreateSession(
    sessionId: string,
    createOpts: CreateOpts,
    assertStartupCurrent?: () => void,
    recovery?: SharedReconnectRecovery,
    preferFallbackOnMissing = false,
  ): Promise<ResolveSessionResult> {
    const runtimeGeneration = createOpts.agentKind === 'acp' ? getSessionRuntimeGeneration(sessionId) : undefined;
    setSendToSessionLockStage(sessionId, 'lazy-create-workdir-probe');
    const okLazy = await ensureWorkDirWithDbFallback(sessionId, createOpts, {
      preferDbWorkingDir: true,
      ...(preferFallbackOnMissing ? { preferFallbackOnMissing: true } : {}),
    });
    if (!okLazy) {
      return {
        kind: 'failure',
        result: toCompatibleMakerSendResult(
          createHostSendFailure(
            'WORKDIR_MISSING',
            `working directory is missing for session ${sessionId}`,
          ),
        ),
      };
    }
    setSendToSessionLockStage(sessionId, 'lazy-create-prepare-options');
    await deps.synthesizeOrcaVendorOptionsFromDb(sessionId, createOpts);
    await loadExtraDirsIfNeeded(sessionId, createOpts, 'lazy-create');
    assertStartupCurrent?.();
    const blocked = checkSharedNativeResume(sessionId, createOpts);
    if (blocked) return blocked;
    try {
      createOpts.preserveStartupStoppedError = true;
      setSendToSessionLockStage(sessionId, 'lazy-create-bootstrap-session');
      const {
        session: lazySess,
        didInjectOrcaInstructions,
        didInjectProjectContext,
      } = await runTaskActionRequest(() => recovery
        ? deps.bootstrapSession(createOpts, assertStartupCurrent, recovery)
        : assertStartupCurrent ? deps.bootstrapSession(createOpts, assertStartupCurrent) : deps.bootstrapSession(createOpts));
      setSendToSessionLockStage(sessionId, 'lazy-create-mark-orca-role');
      await deps.markOrcaRoleIfNeeded(lazySess.id, createOpts.orcaRole);
      deps.broadcastSessionCreated(lazySess.id);
      deps.log.info('send: lazy create-session', {
        sessionId,
        agentKind: createOpts.agentKind,
        model: createOpts.model,
        fastMode: createOpts.fastMode ?? 'default',
        usedOrcaInstructions: didInjectOrcaInstructions,
        usedProjectContext: didInjectProjectContext,
        extraDirsCount: createOpts.extraDirs?.length ?? 0,
      });
      return { kind: 'session', session: lazySess };
    } catch (startupError) {
      assertStartupCurrent?.();
      const actionRequired = actionRequiredStartup(startupError, 'LAZY_CREATE_FAILED');
      if (actionRequired) return { kind: 'failure', result: actionRequired };
      const revoked = byokRelayRevokedStartup(startupError, 'LAZY_CREATE_FAILED');
      if (revoked) return { kind: 'failure', result: revoked };
      const err = startupError instanceof AgentStartupStoppedError ? startupError.cause : startupError;
      if (startupError instanceof AgentStartupStoppedError && runtimeGeneration !== undefined && createOpts.agentKind === 'acp'
        && !createOpts.remoteHostId && (!createOpts.agentDeviceId || createOpts.agentDeviceId === 'local')
        && err instanceof AcpConnectionClosedError && err.info.reason === 'peer-exited'
        && !err.info.hostStopReason && err.info.startupFailure === 'shared-service-timeout') {
        const outcome = createHostSendFailure('LAZY_CREATE_FAILED', err.message);
        Object.defineProperty(outcome, LOCAL_ACP_STARTUP_RETRY_GENERATION, { value: runtimeGeneration });
        return { kind: 'failure', result: toCompatibleMakerSendResult(outcome) };
      }
      if (startupError instanceof AgentStartupStoppedError && err instanceof CodexAccountReadDeferred) {
        return { kind: 'failure', result: codexAccountReadDeferredSendResult('LAZY_CREATE_FAILED', err) };
      }
      const admission = startupAdmissionForError(startupError);
      if (admission && err instanceof Error) {
        return { kind: 'failure', result: toCompatibleMakerSendResult(
          createHostSendFailure('LAZY_CREATE_FAILED', err.message, { startupAdmission: admission }),
        ) };
      }
      if (err instanceof ProviderGroupUsageLimitError) throw err;
      if (isCredentialModeSwitchBusyError(err)) {
        return {
          kind: 'failure',
          result: toCompatibleMakerSendResult(
            createHostSendFailure('CREDENTIAL_SWITCH_BUSY', err.message, {
              busySessionIds: err.sessionIds,
            }),
          ),
        };
      }
      if (err instanceof CodexResumePreparationBlockedError) {
        deps.log.warn('send: Codex resume preparation blocked during lazy create', {
          sessionId,
          error: err.message,
        });
        return {
          kind: 'failure',
          result: toCompatibleMakerSendResult(
            createHostSendFailure('LAZY_CREATE_FAILED', CODEX_RESUME_NOT_READY_WIRE_MESSAGE),
          ),
        };
      }
      const missingAcp = startupError instanceof AgentStartupStoppedError && err instanceof AcpResumeUnavailableError
        && err.why === 'missing' && err.sessionId === createOpts.resumeSessionId && runtimeGeneration !== undefined;
      const replayScope = readStartupReplayScope(startupError);
      const remoteAgentDeviceId = !createOpts.remoteHostId && typeof createOpts.agentDeviceId === 'string' && createOpts.agentDeviceId.length > 0
        ? createOpts.agentDeviceId
        : undefined;
      return {
        kind: 'failure',
        ...(missingAcp ? { missingAcpGeneration: runtimeGeneration } : {}),
        result: toCompatibleMakerSendResult(
          createHostSendFailure(
            'LAZY_CREATE_FAILED',
            startupFailureMessage(err, 'lazy create failed'),
            replayScope || remoteAgentDeviceId
              ? {
                  ...(replayScope ? { startupReplayScope: replayScope } : {}),
                  ...(remoteAgentDeviceId ? { remoteAgentDeviceId } : {}),
                }
              : undefined,
          ),
        ),
      };
    }
  }

  async function rebuildClosingOrErrorSession(
    sessionId: string,
    createOpts: unknown,
    signal: AbortSignal | undefined,
    contextSuffix: string,
    beforeStart?: () => Promise<void>,
    preferFallbackOnMissing = false,
  ): Promise<ResolveSessionResult> {
    return deps.withRehydrateCloseSuppressed(sessionId, async () => {
      await beforeStart?.();
      await deps.ensureRemoteReadyForSessionStart({ session: undefined, createOpts });
      if (signal?.aborted) {
        return {
          kind: 'failure' as const,
          result: toCompatibleMakerSendResult(
            toDesktopSessionDispatchOutcome(
              { accepted: false, reason: 'cancelled-before-dispatch' },
              { source: 'maker-ipc', context: `SEND/${sessionId}/${contextSuffix}` },
            ),
          ),
        };
      }
      const co = deps.buildCreateOptsWithStderr({ ...(createOpts as CreateOpts), id: sessionId });
      await deps.reconcileCreateOptsWithDb?.(sessionId, co);
      return lazyCreateSession(sessionId, co, undefined, undefined, preferFallbackOnMissing);
    });
  }

  return {
    async preparePiSkillRuntime(sessionId, workingDir, preferences, assertStartupCurrent) {
      const opts = await deps.readWorkingDirectoryRecoveryCreateOpts(sessionId);
      assertStartupCurrent?.();
      if (opts.agentKind !== 'pi' || opts.workingDir !== workingDir) {
        throwIpcError('PRECONDITION_FAILED', 'Session engine or working directory changed');
      }
      const live = deps.getSession(sessionId);
      const liveNeedsRebuild = live != null && (live.getStatus?.() === 'error' || isClosingOrClosedSession(live));
      if (live && !liveNeedsRebuild) {
        if (live.agentKind !== 'pi' || live.workDir !== workingDir ||
            (live.agentDeviceId ?? null) !== (opts.agentDeviceId ?? null)) {
          throwIpcError('PRECONDITION_FAILED', 'Running session no longer matches the selected project');
        }
        live.retryFailedRuntimeCapabilityCapture?.();
        return;
      }
      const co = deps.buildCreateOptsWithStderr({ ...opts, ...preferences, id: sessionId });
      const result = liveNeedsRebuild
        ? await deps.withRehydrateCloseSuppressed(sessionId, () => lazyCreateSession(sessionId, co, assertStartupCurrent))
        : await lazyCreateSession(sessionId, co, assertStartupCurrent);
      if (result.kind === 'failure') {
        const outcome = result.result.outcome;
        throwIpcError('PRECONDITION_FAILED', outcome?.kind === 'host-send' ? outcome.message : 'Pi startup failed');
      }
    },
    async prewarmSession(sessionId, createOpts) {
      if (deps.getSession(sessionId)) return false;
      const lazy = await lazyCreateSession(sessionId, createOpts);
      return lazy.kind === 'session';
    },
    async hydrateActiveOrcaSession(sessionId, queuedOpts) {
      const sess = deps.getSession(sessionId);
      if (!sess) return false;
      const createOpts = queuedOpts.orcaRole === 'lead' ? { ...queuedOpts, agentKind: sess.agentKind } : queuedOpts;
      const hydrated = await hydrateActiveOrcaSessionIfNeeded(sess, createOpts, false);
      if (sess.agentKind === 'acp' && hydrated?.kind === 'failure') {
        const outcome = hydrated.result.outcome;
        throw new Error(outcome?.kind === 'host-send' ? outcome.message : 'Collaboration tools could not be restored.');
      }
      return hydrated?.kind === 'session';
    },
    async sendToAgentAccepted(
      sessionId,
      message,
      createOpts,
      sendOpts,
    ): Promise<DesktopMakerSendResult> {
      if (typeof sessionId !== 'string') throwIpcError('INVALID_PARAMS', 'sessionId required');
      setSendToSessionLockStage(sessionId, 'prepare-external-input');
      if (deps.prepareExternalInput) await deps.prepareExternalInput(sessionId);
      const dispatchProductTurn = deps.prepareProductTurn?.(sessionId);
      const requestedSendOpts = { ...((sendOpts ?? {}) as MakerSendOptions) };
      if (isSendToSessionLockHeldByCurrentCall(sessionId)) {
        requestedSendOpts[STARTED_WITH_SEND_LOCK] = true;
      }
      if (!requestedSendOpts.signal?.aborted) {
        if (requestedSendOpts[SESSION_ACTIVE_VERIFIED] !== true) {
          setSendToSessionLockStage(sessionId, 'restore-archived-session');
          if (requestedSendOpts.skipArchivedRestore === true) {
            await deps.assertSessionActiveForSend?.(sessionId);
          } else {
            await deps.restoreArchivedSessionForSend?.(sessionId);
          }
        }
        if (deps.promoteProjectQuery && !requestedSendOpts.signal?.aborted) {
          setSendToSessionLockStage(sessionId, 'promote-project-query');
          const directory = await deps.promoteProjectQuery(sessionId, requestedSendOpts.signal, (createOpts as CreateOpts | undefined)?.workingDir);
          if (directory) {
            const original = (createOpts as CreateOpts | undefined) ?? await deps.readWorkingDirectoryRecoveryCreateOpts(sessionId);
            createOpts = { ...original, id: sessionId, workingDir: directory, resumeSessionId: undefined };
          }
        }
      }
      const sendOrigin = requestedSendOpts.persistUserMessage?.origin ?? requestedSendOpts.origin;
      const scheduled = !!sendOrigin && typeof sendOrigin === 'object' &&
        (sendOrigin as { kind?: unknown }).kind === 'scheduler';
      const runtimePreparation = deps.prepareRuntimeTurn?.(sessionId,
        requestedSendOpts[AUTO_REVIEW_SOURCE_CONTENT] ?? requestedSendOpts[MAIN_OWNED_SEND_CONTEXT]?.rawChannelText ?? message,
        requestedSendOpts.signal, requestedSendOpts.onRuntimePreparation);
      if (runtimePreparation) {
        setSendToSessionLockStage(sessionId, 'prepare-runtime-turn');
        const runtime = await runtimePreparation;
        if (runtime.failure && !requestedSendOpts.signal?.aborted) return runtime.failure;
        Object.assign(requestedSendOpts, runtime.options);
      }
      const rawClientId = requestedSendOpts.persistUserMessage?.clientId;
      const clientId = typeof rawClientId === 'string' ? rawClientId : undefined;
      const nextInput = typeof message === 'string' ? message
        : message && typeof message === 'object' && 'content' in message ? message.content : undefined;
      const nextInputText = typeof nextInput === 'string' ? nextInput : extractPlainText(nextInput);
      const nextInputChars = nextInputText.length;
      const hasImages = messageContainsImage(message, requestedSendOpts.persistUserMessage?.content);
      const isAutoResume = requestedSendOpts.persistUserMessage?.autoResume === true;
      const safetyRebuild = requestedSendOpts.cleanSafetyRebuild;
      const isContinueAfterErrorPrompt =
        !safetyRebuild
        && (extractPlainText(nextInput).trim() === CONTINUE_AFTER_ERROR_PROMPT
          || extractPlainText(requestedSendOpts.persistUserMessage?.content).trim() === CONTINUE_AFTER_ERROR_PROMPT);
      const cleanSafetyRebuildRequest = safetyRebuild || isContinueAfterErrorPrompt
        ? (() => {
            const retryClientId = typeof safetyRebuild === 'object'
              ? safetyRebuild.retryClientId
              : (requestedSendOpts.persistUserMessage?.automaticReplaySourceClientId ?? requestedSendOpts.retryUserClientId);
            const refusedTurnClientId = typeof safetyRebuild === 'object'
              ? safetyRebuild.refusedTurnClientId
              : undefined;
            return {
              ...(retryClientId ? { retryClientId } : {}),
              ...(refusedTurnClientId ? { refusedTurnClientId } : {}),
              ...(isContinueAfterErrorPrompt ? { onlyIfTrailingRefusal: true as const } : {}),
            };
          })()
        : undefined;
      if (!sessionRuntimeGenerationMatches(sessionId, requestedSendOpts[LOCAL_ACP_STARTUP_RETRY_GENERATION])) return supersededAcpRetry();
      try {
        setSendToSessionLockStage(sessionId, 'apply-pending-agent-switch');
        await deps.applyPendingAgentSwitch?.(
          sessionId,
          requestedSendOpts.signal || scheduled || clientId || nextInputChars > 0 || hasImages || isAutoResume || cleanSafetyRebuildRequest ? {
            ...(requestedSendOpts.signal ? { signal: requestedSendOpts.signal } : {}),
            ...(scheduled ? { scheduled: true } : {}),
            ...(clientId ? { clientId } : {}),
            ...(nextInputChars > 0 ? { nextInputChars } : {}),
            ...(hasImages ? { hasImages: true } : {}),
            ...(isAutoResume ? { autoResume: true } : {}),
            ...(requestedSendOpts.retryUserClientId ? { retryClientId: requestedSendOpts.retryUserClientId } : {}),
            ...(cleanSafetyRebuildRequest ? { cleanSafetyRebuild: cleanSafetyRebuildRequest } : {}),
          } : undefined,
        );
      } catch (error) {
        if (isWorkingDirectoryNotReadyError(error)) {
          return toCompatibleMakerSendResult(
            createHostSendFailure(
              'WORKDIR_MISSING',
              `working directory is missing for session ${sessionId}`,
            ),
          );
        }
        if (!isCredentialModeSwitchBusyError(error)) throw error;
        return toCompatibleMakerSendResult(createHostSendFailure('CREDENTIAL_SWITCH_BUSY', error.message, {
          busySessionIds: error.sessionIds,
        }));
      }
      if (cleanSafetyRebuildRequest && !requestedSendOpts.signal?.aborted) {
        setSendToSessionLockStage(sessionId, 'prepare-safety-rebuild');
        await deps.prepareCleanSafetyRebuild?.(sessionId, {
          ...cleanSafetyRebuildRequest,
          ...(requestedSendOpts.signal ? { signal: requestedSendOpts.signal } : {}),
        });
      }
      try {
        const promptPreparation = deps.prepareRuntimePrompt?.(sessionId);
        if (promptPreparation) {
          setSendToSessionLockStage(sessionId, 'prepare-runtime-prompt');
          requestedSendOpts.onRuntimePreparation?.();
          await promptPreparation;
        }
      } catch (error) {
        if (!(error instanceof RuntimePluginControlError) || requestedSendOpts.signal?.aborted) throw error;
        return toCompatibleMakerSendResult(createHostSendFailure(error.action === 'skip' ? 'PLUGIN_TURN_SKIPPED' : 'PLUGIN_TURN_BLOCKED',
          'The selected system prompt provider is unavailable.'));
      }
      if (requestedSendOpts.signal?.aborted) {
        return toCompatibleMakerSendResult(
          toDesktopSessionDispatchOutcome(
            { accepted: false, reason: 'cancelled-before-dispatch' },
            { source: 'maker-ipc', context: `SEND/${sessionId}/before-session` },
          ),
        );
      }
      const isSharedTask = Boolean(requestedSendOpts.peerInbox || requestedSendOpts.persistUserMessage?.sharedTaskAuthor)
        || isSessionSharedTaskActive(sessionId);
      if (isSharedTask) {
        await noteSharedChannelSession(sessionId);
      }
      let retryHandoff: { full: string; forRetry: string } | undefined;
      const retrySource = requestedSendOpts.persistUserMessage?.automaticReplaySourceClientId;
      const inputOrigin = requestedSendOpts[MAIN_OWNED_SEND_CONTEXT]?.origin ?? sendOrigin;
      const localTurn = clientId && !retrySource &&
        !isAutoResume && !requestedSendOpts.peerInbox && !requestedSendOpts.persistUserMessage?.sharedTaskAuthor &&
        !requestedSendOpts.directSessionRecovery &&
        !requestedSendOpts[ASYNC_QUESTION_ANSWER] && !requestedSendOpts[MCP_APP_MESSAGE_GUARD] &&
        (!inputOrigin || (inputOrigin as { kind?: unknown }).kind === 'desktop') &&
        requestedSendOpts.persistUserMessage?.delivery !== 'steer';
      const retryUserClientId = requestedSendOpts.retryUserClientId;
      const localInput = localTurn && !retryUserClientId;
      const freshInputClientId = localInput && !isSharedTask && !/^(?:\/|\[UI_ACTION_TRIGGER\])/.test(nextInputText.trimStart())
        ? clientId : undefined;
      const receipt = requestedSendOpts.persistUserMessage?.[FORWARDED_REQUEST_RECEIPT];
      const desktopTurn = localTurn && !scheduled && !requestedSendOpts[QUEUED_TURN_BATCH] &&
        !requestedSendOpts.fromDeviceLinkClient && !requestedSendOpts.fromMobileClient && !requestedSendOpts.deviceLinkRecovery &&
        requestedSendOpts[DEVICE_INPUT_ORIGIN] !== 'remote';
      const manualContinuation = desktopTurn && !retryUserClientId && isContinueAfterErrorPrompt &&
        !hasImages && typeof receipt === 'object' && receipt !== null &&
        receipt.kind === 'delegated-continuation' && receipt.interrupted === true;
      const userInitiatedRecovery = requestedSendOpts.userInitiatedRecovery === true && !isAutoResume;
      const manualMediaInput = desktopTurn && !isSharedTask && !receipt && !safetyRebuild &&
        isDeviceInputSource(requestedSendOpts.persistUserMessage) &&
        (userInitiatedRecovery || requestedSendOpts[DEVICE_INPUT_ORIGIN] === 'local');
      let acpMediaRecovery: AcpMediaRecovery | undefined;
      if (manualContinuation) {
        acpMediaRecovery = 'continue';
      } else if (manualMediaInput && retryUserClientId && userInitiatedRecovery && !hasImages && nextInputText.trim()) {
        acpMediaRecovery = { retryUserClientId };
      } else if (manualMediaInput && !retryUserClientId) {
        const retryWithProgress = userInitiatedRecovery && acceptedAttachmentReplay(requestedSendOpts) &&
          !hasImages && nextInputText.startsWith(CONTINUE_AFTER_ERROR_PROMPT);
        if (freshInputClientId || retryWithProgress) acpMediaRecovery = 'follow-up';
      }
      try {
        setSendToSessionLockStage(sessionId, 'prepare-unhealthy-session');
        const agentKind = (createOpts as CreateOpts | undefined)?.agentKind;
        const codexPlainTextFollowup = freshInputClientId && desktopTurn && (!agentKind || agentKind === 'codex')
          && requestedSendOpts[DEVICE_INPUT_ORIGIN] === 'local' && isDeviceInputSource(requestedSendOpts.persistUserMessage)
          && !isContinueAfterErrorPrompt && !safetyRebuild && !receipt && !hasImages
          && isPlainShortText(nextInputText) && isShortTextFollowup(requestedSendOpts.persistUserMessage?.content)
          && (typeof nextInput === 'string' || (Array.isArray(nextInput) && nextInput.every(block => block?.type === 'text')));
        if (codexPlainTextFollowup) {
          await deps.prepareUnhealthySession?.(sessionId, undefined, freshInputClientId, userInitiatedRecovery, acpMediaRecovery, true);
        } else if (acpMediaRecovery) {
          await deps.prepareUnhealthySession?.(sessionId, undefined, freshInputClientId, userInitiatedRecovery, acpMediaRecovery);
        } else {
          await deps.prepareUnhealthySession?.(sessionId, retrySource ? {
            userClientId: retrySource,
            onHandoff: (full, forRetry) => { retryHandoff = { full, forRetry }; },
          } : undefined, freshInputClientId, userInitiatedRecovery);
        }
      } catch (error) {
        if (!(error instanceof SharedMemoryScrubBlockedError)) throw error;
        return toCompatibleMakerSendResult(createHostSendFailure('SEND_FAILED', error.message));
      }
      let sess = deps.getSession(sessionId);
      let awaitingExistingClose = false;
      if (sess?.getStatus?.() === 'error') {
        deps.log.info('send: error session requires recovery before dispatch', { sessionId });
        sess = undefined;
        awaitingExistingClose = true;
      } else if (createOpts && isClosingOrClosedSession(sess)) {
        deps.log.info('send: closing session requires rebuild before dispatch', { sessionId });
        sess = undefined;
        awaitingExistingClose = true;
      }
      if (sess && !sess.isTurnRunning() && sharedSessionCarriesAccountIndex(sessionId, isSharedTask)) {
        if (!createOpts) {
          return toCompatibleMakerSendResult(
            createHostSendFailure('SEND_FAILED', SHARED_MEMORY_SCRUB_BLOCKED_MESSAGE),
          );
        }
        try {
          const replacement = { ...(createOpts as CreateOpts), id: sessionId };
          await deps.reconcileCreateOptsWithDb?.(sessionId, replacement);
          const blocked = checkSharedNativeResume(sessionId, replacement);
          if (blocked) return blocked.result;
          if (deps.getSession(sessionId) !== sess || sess.isTurnRunning()) {
            return toCompatibleMakerSendResult(
              createHostSendFailure('SEND_FAILED', SHARED_MEMORY_SCRUB_BLOCKED_MESSAGE),
            );
          }
          await deps.closeSessionIfCurrent(sessionId);
        } catch (error) {
          deps.log.warn('send: could not restart shared task without the account memory index; pausing send', {
            sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
          return toCompatibleMakerSendResult(
            createHostSendFailure('SEND_FAILED', SHARED_MEMORY_SCRUB_BLOCKED_MESSAGE),
          );
        }
        if (deps.getSession(sessionId) === sess) {
          return toCompatibleMakerSendResult(
            createHostSendFailure('SEND_FAILED', SHARED_MEMORY_SCRUB_BLOCKED_MESSAGE),
          );
        }
        deps.log.info('send: restarted shared task without the account memory index before dispatch', { sessionId });
        sess = undefined;
      }
      if (createOpts && sess?.hasRecyclableProjectResourceDrift?.()) {
        await deps.closeSessionIfCurrent(sessionId);
        deps.log.info('send: project resources drifted, recycling runtime before dispatch', { sessionId });
        sess = undefined;
      }
      if (sess?.isTurnRunning()) {
        throwIpcError('SESSION_RUNNING', `Session ${sessionId} is already running a turn`);
      }
      if (awaitingExistingClose && createOpts) {
        const rebuilt = await rebuildClosingOrErrorSession(
          sessionId,
          createOpts,
          requestedSendOpts.signal,
          'before-closing-rebuild',
          undefined,
          scheduled,
        );
        if (rebuilt.kind === 'failure') return rebuilt.result;
        return dispatch(
          rebuilt.session,
          message,
          requestedSendOpts,
          sessionId,
          createOpts,
          dispatchProductTurn,
          undefined,
          retryHandoff,
          true,
        );
      }
      setSendToSessionLockStage(sessionId, 'ensure-remote-ready');
      await deps.ensureRemoteReadyForSessionStart({ session: sess, createOpts });

      if (sess) {
        setSendToSessionLockStage(sessionId, 'probe-working-dir');
        const dbDir = !sess.remoteHostId
          ? await deps.readSessionWorkingDirFromDb(sessionId).catch((error) => {
              deps.workdirDiagnostics?.warn('workdir DB lookup failed', {
                ...workdirDiagnosticContext(sessionId, sess!.workDir), source: 'live',
                code: workdirDiagnosticErrorCode(error),
              });
              return null;
            })
          : null;
        const fallbackDir = dbDir && dbDir !== sess.workDir ? dbDir : null;
        if (fallbackDir) deps.workdirDiagnostics?.info('workdir DB fallback candidate', {
          ...workdirDiagnosticContext(sessionId, sess.workDir), source: 'live',
          dbDirectoryRef: workdirDiagnosticId(fallbackDir),
          sameNormalizedDirectory: normalizeWorkingDirForStorage(fallbackDir) === normalizeWorkingDirForStorage(sess.workDir),
        });
        const liveCheckOpts = fallbackDir
          ? { suppressMissingBroadcast: true, ...(scheduled ? { preferFallbackOnMissing: true } : {}) }
          : scheduled
            ? { preferFallbackOnMissing: true }
            : undefined;
        const ok = await deps.checkWorkDirExists(
          sessionId,
          sess.workDir,
          sess.agentKind,
          sess.remoteHostId,
          ...(liveCheckOpts ? [liveCheckOpts] : []),
        );
        const recoveredDir = !sess.remoteHostId
          ? deps.resolveRecoveredWorkingDir?.(sessionId, sess.workDir) ?? sess.workDir
          : sess.workDir;
        const liveDirNeedsRecovery =
          recoveredDir !== sess.workDir ||
          ((sess.agentKind === 'claude-code' || sess.agentKind === 'pi') &&
          !!deps.peekWorkingDirectoryRecoveryNote?.(sessionId, sess.workDir));
        const persistedDir = fallbackDir && !sess.remoteHostId
          ? deps.resolveRecoveredWorkingDir?.(sessionId, fallbackDir) ?? fallbackDir
          : null;
        const persistedDirDrifted =
          !!persistedDir && !workingDirEquals(persistedDir, sess.workDir);
        const persistedDirReady =
          ok && !liveDirNeedsRecovery && persistedDirDrifted
            ? await isUsablePersistedWorkingDir(
                sessionId,
                fallbackDir!,
                sess.agentKind,
                sess.remoteHostId,
              )
            : false;
        const needsCwdRefresh = ok && !sess.remoteHostId &&
          (liveDirNeedsRecovery || persistedDirReady);
        if ((!ok && fallbackDir) || needsCwdRefresh) {
          deps.workdirDiagnostics?.info('workdir runtime refresh requested', {
            ...workdirDiagnosticContext(sessionId, sess.workDir),
            reason: needsCwdRefresh ? 'recovered-directory' : 'db-fallback',
            targetDirectoryRef: workdirDiagnosticId(needsCwdRefresh ? recoveredDir : fallbackDir!),
          });
          const supplied = (createOpts as CreateOpts | undefined) ??
            await deps.readWorkingDirectoryRecoveryCreateOpts(sessionId);
          const startupPreferences = sess.hostStartupPreferences ?? {};
          const preferences = Object.fromEntries(Object.entries(startupPreferences)
            .filter(([key]) => supplied[key as keyof typeof startupPreferences] === undefined));
          const co = deps.buildCreateOptsWithStderr({
            ...supplied,
            ...preferences,
            id: sessionId,
            workingDir: needsCwdRefresh
              ? (liveDirNeedsRecovery ? recoveredDir : fallbackDir!)
              : fallbackDir!,
            agentKind: sess.agentKind,
            remoteHostId: sess.remoteHostId ?? undefined,
          });
          const recovered = await rehydrateActiveSession(
            sessionId,
            co,
            requestedSendOpts.fromDeviceLinkClient === true,
            'workdir',
            scheduled,
          );
          deps.workdirDiagnostics?.info('workdir runtime refresh completed', {
            ...workdirDiagnosticContext(sessionId, co.workingDir), outcome: recovered.kind,
          });
          if (recovered.kind === 'failure') return recovered.result;
          sess = recovered.session;
        } else if (!ok) {
          return toCompatibleMakerSendResult(
            createHostSendFailure(
              'WORKDIR_MISSING',
              `working directory is missing for session ${sessionId}`,
            ),
          );
        } else if (persistedDirDrifted) {
          deps.log.warn('send: persisted working dir unavailable, refusing to send in the live cwd', {
            sessionId,
            liveWorkingDir: sess.workDir,
            persistedWorkingDir: fallbackDir,
          });
          deps.workdirDiagnostics?.warn('workdir send refused: persisted directory unavailable', {
            ...workdirDiagnosticContext(sessionId, fallbackDir!),
            source: 'live',
            liveDirectoryRef: workdirDiagnosticId(sess.workDir),
          });
          return toCompatibleMakerSendResult(
            createHostSendFailure(
              'WORKDIR_MISSING',
              `working directory is missing for session ${sessionId}`,
            ),
          );
        }
        if (createOpts) {
          setSendToSessionLockStage(sessionId, 'hydrate-orca-session');
          const hydrated = await hydrateActiveOrcaSessionIfNeeded(
            sess,
            createOpts as CreateOpts,
            requestedSendOpts.fromDeviceLinkClient === true,
            scheduled,
          );
          if (hydrated?.kind === 'failure') return hydrated.result;
          if (hydrated) sess = hydrated.session;
        }
      }

      return dispatch(sess, message, requestedSendOpts, sessionId, createOpts, dispatchProductTurn,
        undefined, retryHandoff, false, false, freshInputClientId);
    },
  };

  async function dispatch(
    sess: MakerSendTransactionSession | undefined | null,
    message: unknown,
    requestedSendOpts: MakerSendOptions,
    sessionId: string,
    createOpts: unknown,
    dispatchProductTurn: (() => void) | undefined,
    recovery?: SharedReconnectRecovery,
    retryHandoff?: { full: string; forRetry: string },
    closingRetry = false,
    alreadyPersistedUserMessage = false,
    freshInputClientId?: string,
  ): Promise<DesktopMakerSendResult> {
      const retryGeneration = requestedSendOpts[LOCAL_ACP_STARTUP_RETRY_GENERATION];
      const retryCurrent = () => sessionRuntimeGenerationMatches(sessionId, retryGeneration);
      if (!retryCurrent()) return supersededAcpRetry();
      recovery?.assertCurrent();
      const dispatchOrigin = requestedSendOpts.persistUserMessage?.origin ?? requestedSendOpts.origin;
      const scheduledDispatch = !!dispatchOrigin && typeof dispatchOrigin === 'object' &&
        (dispatchOrigin as { kind?: unknown }).kind === 'scheduler';
      if (!sess) {
        if (!createOpts)
          throwIpcError('NOT_FOUND', `Session ${sessionId} not found and no createOpts provided`);
        const co = deps.buildCreateOptsWithStderr({ ...(createOpts as CreateOpts), id: sessionId });
        setSendToSessionLockStage(sessionId, 'reconcile-create-opts');
        await deps.reconcileCreateOptsWithDb?.(sessionId, co);
        recovery?.assertCurrent();
        if (!retryCurrent()) return supersededAcpRetry();
        let lazy = await lazyCreateSession(sessionId, co, recovery?.assertCurrent, recovery, scheduledDispatch);
        if (lazy.kind === 'failure' && lazy.missingAcpGeneration !== undefined && freshInputClientId
          && !recovery && !scheduledDispatch && !requestedSendOpts.fromDeviceLinkClient
          && !co.remoteHostId && !co.agentDeviceId && !co.orcaRole
          && co.agentKind === 'acp' && co.resumeSessionId && co.providerId && !requestedSendOpts.signal?.aborted
          && deps.prepareMissingAcpSession && deps.reconcileCreateOptsWithDb && deps.peekPendingHandoff) {
          const generation = lazy.missingAcpGeneration;
          const providerId = co.providerId;
          let superseded = false;
          const assertRoute = () => {
            requestedSendOpts.signal?.throwIfAborted();
            if (!sessionRuntimeGenerationMatches(sessionId, generation)) {
              superseded = true;
              throw new Error('Plugin route changed');
            }
          };
          const assertCurrent = () => {
            assertRoute();
            if (deps.getSession(sessionId)) {
              superseded = true;
              throw new Error('Session changed during plugin history recovery');
            }
          };
          let stage = 'prepare';
          try {
            assertCurrent();
            await deps.prepareMissingAcpSession(sessionId, assertCurrent, requestedSendOpts.signal, {
              missingAcp: { sdkSessionId: co.resumeSessionId, providerId },
              userClientId: freshInputClientId,
              onHandoff: (full, forRetry) => { retryHandoff = { full, forRetry }; },
            });
            stage = 'reconcile';
            await deps.reconcileCreateOptsWithDb(sessionId, co);
            stage = 'check-handoff';
            if (co.resumeSessionId || co.agentKind !== 'acp' || co.providerId !== providerId || co.agentDeviceId
              || co.remoteHostId || !await deps.peekPendingHandoff(sessionId)) return lazy.result;
            assertCurrent();
          } catch (error) {
            if (!superseded && !requestedSendOpts.signal?.aborted && !(error instanceof Error && error.name === 'AbortError')) {
              deps.log.warn('send: ACP history recovery failed', { stage });
            }
            return lazy.result;
          }
          lazy = await lazyCreateSession(sessionId, co, assertRoute);
        }
        if (lazy.kind === 'failure') {
          if (recovery) throw recovery.error;
          return lazy.result;
        }
        sess = lazy.session;
        recovery?.onReplacementSession(sess);
      }

      const identity = currentCodexAccountReadRetryIdentity({ agentKind: sess.agentKind, providerId: getSessionProvider(sessionId),
        agentDeviceId: sess.agentDeviceId, remoteHostId: sess.remoteHostId });
      let assertCodexReadRetryDispatchable: (() => void) | undefined;
      if (identity) {
        const current = sess;
        const assertSessionCurrent = () => {
          if (deps.getSession(sessionId) !== current || isClosingOrClosedSession(current)
            || current.agentKind !== 'codex' || current.remoteHostId || current.agentDeviceId)
            throw codexAccountReadRetryIdentityChanged();
        };
        try {
          assertSessionCurrent();
          setSendToSessionLockStage(sessionId, 'revalidate-codex-account');
          const assertAccountDispatchable = await current.revalidateCodexAccountReadRetry?.(identity);
          if (!assertAccountDispatchable) throw codexAccountReadRetryIdentityChanged();
          assertCodexReadRetryDispatchable = () => {
            assertSessionCurrent();
            assertAccountDispatchable();
          };
          assertCodexReadRetryDispatchable();
        } catch (error) {
          const message = startupFailureMessage(error, codexAccountReadRetryIdentityChanged().message);
          return toCompatibleMakerSendResult(createHostSendFailure('LAZY_CREATE_FAILED', message));
        }
      }
      if (!retryCurrent() || (retryGeneration !== undefined && sess.agentKind !== 'acp')) return supersededAcpRetry();
      if (sess.isTurnRunning()) {
        throwIpcError('SESSION_RUNNING', `Session ${sessionId} is already running a turn`);
      }
      if (requestedSendOpts.toolsDisabled && sess.agentKind === 'acp'
        && sess.capabilities?.turnPermissionPolicy?.supported.supported !== true) {
        return toCompatibleMakerSendResult(createHostSendFailure('SEND_FAILED', ACP_TOOL_FREE_TURN_UNSUPPORTED_MESSAGE));
      }
      if (
        requestedSendOpts.ackInterruptedTurnOnDispatch !== undefined &&
        typeof requestedSendOpts.ackInterruptedTurnOnDispatch !== 'boolean'
      ) {
        throwIpcError('INVALID_PARAMS', 'ackInterruptedTurnOnDispatch must be a boolean');
      }
      let outgoingMessage = message;
      let outgoingSendOpts: unknown = requestedSendOpts;
      const attachInitiator = (hint: AgentSendToSessionHint | undefined): AgentSendToSessionHint | undefined => {
        const initiatorSessionId = sess.sendToSessionInitiatorId ?? sess.sendToSessionHint?.initiatorSessionId;
        return hint && initiatorSessionId && !hint.initiatorSessionId
          ? { ...hint, initiatorSessionId }
          : hint;
      };
      let dynamicSendToSessionHint: AgentSendToSessionHint | undefined;
      let hasDynamicSendToSessionHint = false;
      const projectQueuedMessage = requestedSendOpts[QUEUED_MESSAGE_PROJECTION];
      if (projectQueuedMessage) {
        dynamicSendToSessionHint = requestedSendOpts.toolsDisabled
          ? undefined
          : attachInitiator(sess.readSendToSessionHint ? await sess.readSendToSessionHint() : sess.sendToSessionHint);
        hasDynamicSendToSessionHint = true;
        if (sess.readSendToSessionHint && deps.getSession(sessionId) !== sess)
          throwIpcError('PRECONDITION_FAILED', 'Task runtime changed while reading message delivery capability');
        const projected = projectQueuedMessage({
          sendToSession: dynamicSendToSessionHint,
          sessionRead: requestedSendOpts.toolsDisabled ? undefined : sess.sessionReadHint,
        });
        outgoingMessage = projected.message;
        outgoingSendOpts = {
          ...requestedSendOpts,
          ...(requestedSendOpts.persistUserMessage ? { persistUserMessage: {
            ...requestedSendOpts.persistUserMessage, agentFacingWireContent: projected.agentFacingWireContent,
          } } : {}),
        };
      }
      let replayFiles: MaterializedAttachments | undefined;
      let cleanupAfterAcceptance: (() => void) | undefined;
      let cleanupBeforeAcceptance: (() => void | Promise<void>) | undefined;
      let cleanupLocalMaterialization: (() => void | Promise<void>) | undefined;
      let userMessagePersisted = !!recovery || alreadyPersistedUserMessage;
      let providerDispatchStarted = false;
      let awaitingSendAck = false;
      let providerDispatchRejected = false;
      let reservedRetryGeneration: number | undefined;
      let undoSchedulerRetryDispatch: (() => void) | undefined;
      let sendAccepted = false;
      let cancelCardReply: (() => void) | undefined;
      let cancelQuestionReply: (() => void) | undefined;
      const peerDeviceId = readWireSourceDevice(requestedSendOpts.sourceDevice)?.deviceId;
      if (deps.materializeDirectSendOssAttachments) {
        const materialized = await deps.materializeDirectSendOssAttachments(
          sessionId,
          outgoingMessage,
          outgoingSendOpts,
          peerDeviceId,
        );
        outgoingMessage = materialized.message;
        if (materialized.sendOpts !== undefined) outgoingSendOpts = materialized.sendOpts;
        replayFiles = materialized.replayFiles;
        cleanupAfterAcceptance = materialized.cleanupAfterAcceptance;
        cleanupBeforeAcceptance = materialized.cleanupBeforeAcceptance;
        cleanupLocalMaterialization = materialized.cleanupLocalMaterialization;
      }
      const cleanupRejectedMaterialization = async (): Promise<void> => {
        if (userMessagePersisted) {
          try {
            cleanupAfterAcceptance?.();
          } catch (err) {
            deps.log.warn('send: direct OSS post-persist cleanup failed', {
              sessionId,
              err: err instanceof Error ? err.message : String(err),
            });
          }
          return;
        }
        if (!cleanupBeforeAcceptance) return;
        try {
          await cleanupBeforeAcceptance();
        } catch (err) {
          deps.log.warn('send: direct OSS materialization cleanup failed', {
            sessionId,
            err: err instanceof Error ? err.message : String(err),
          });
        }
      };
      const cleanupAcceptedNonPersistedMaterialization = async (): Promise<void> => {
        if (userMessagePersisted || !cleanupLocalMaterialization) return;
        try {
          await cleanupLocalMaterialization();
        } catch (err) {
          deps.log.warn('send: accepted direct OSS local cleanup failed', {
            sessionId,
            err: err instanceof Error ? err.message : String(err),
          });
        }
      };
      if (requestedSendOpts.signal?.aborted) {
        await cleanupRejectedMaterialization();
        return toCompatibleMakerSendResult(
          toDesktopSessionDispatchOutcome(
            { accepted: false, reason: 'cancelled-before-dispatch' },
            { source: 'maker-ipc', context: `SEND/${sessionId}/materialize` },
          ),
        );
      }
      let normalized: IpcUserMessage;
      try {
        const replay = acceptedAttachmentReplay(requestedSendOpts);
        normalized = replay
          ? await deps.prepareSendUserMessage(sessionId, outgoingMessage, replay, peerDeviceId)
          : peerDeviceId
            ? await deps.prepareSendUserMessage(sessionId, outgoingMessage, undefined, peerDeviceId)
            : await deps.prepareSendUserMessage(sessionId, outgoingMessage);
      } catch (err) {
        await cleanupRejectedMaterialization();
        throw err;
      }
      const workdirRecoveryNote = shouldPrependMobileClientPromptNote(normalized, sess.agentKind)
        ? deps.peekWorkingDirectoryRecoveryNote?.(sessionId, sess.workDir) ?? null
        : null;
      const withRecoveryNote = workdirRecoveryNote
        ? prependNoteToWireUserMessage(normalized as HandoffWireMessage, workdirRecoveryNote)
        : normalized;
      const retryHandoffClientId = requestedSendOpts.persistUserMessage?.handoffRetryClientId
        ?? requestedSendOpts.persistUserMessage?.automaticReplaySourceClientId ?? requestedSendOpts.retryUserClientId;
      const fullPendingHandoff = !isPureControlSlashCommand(normalized as HandoffWireMessage)
        ? (await deps.peekPendingHandoff?.(sessionId, retryHandoffClientId)) ?? null
        : null;
      const pendingHandoff = retryHandoff?.full && fullPendingHandoff?.endsWith(retryHandoff.full)
        ? fullPendingHandoff.slice(0, -retryHandoff.full.length) + retryHandoff.forRetry
        : fullPendingHandoff;
      const attachedHandoff = pendingHandoff
        ? attachHandoffToUserMessage(withRecoveryNote as HandoffWireMessage, pendingHandoff, sess.agentKind)
        : { wire: withRecoveryNote as HandoffWireMessage, attached: false };
      const withHandoff = attachedHandoff.wire;
      const soForReconcile = (outgoingSendOpts ?? {}) as MakerSendOptions;
      const reconcilePersistContent = soForReconcile.persistUserMessage?.content;
      const reconcilePersistText =
        reconcilePersistContent !== undefined
          ? extractPlainText(reconcilePersistContent).trim()
          : '';
      const reconcileHasAttachments = (() => {
        if (typeof reconcilePersistContent !== 'string') return false;
        if (!reconcilePersistContent.startsWith('{')) return false;
        try {
          const parsed = JSON.parse(reconcilePersistContent) as {
            images?: unknown;
            files?: unknown;
          };
          return (
            (Array.isArray(parsed.images) && parsed.images.length > 0) ||
            (Array.isArray(parsed.files) && parsed.files.length > 0)
          );
        } catch {
          return false;
        }
      })();
      const reconcileSlashRanges = (() => {
        if (typeof reconcilePersistContent !== 'string') return undefined;
        if (!reconcilePersistContent.startsWith('{')) return undefined;
        try {
          const parsed = JSON.parse(reconcilePersistContent) as { slashCommandRanges?: unknown };
          return Array.isArray(parsed.slashCommandRanges) ? parsed.slashCommandRanges : undefined;
        } catch {
          return undefined;
        }
      })();
      const startsWithSlashCommand =
        reconcileSlashRanges !== undefined
          ? reconcileSlashRanges.some((range) => (range as { start?: unknown } | null)?.start === 0)
          : reconcilePersistText.startsWith('/');
      const isOrdinaryUserTurn =
        soForReconcile.origin === undefined &&
        soForReconcile.persistUserMessage?.autoResume !== true &&
        soForReconcile.persistUserMessage?.origin === undefined &&
        soForReconcile.persistUserMessage?.delivery !== 'steer' &&
        (reconcilePersistText.length > 0 || reconcileHasAttachments) &&
        !startsWithSlashCommand &&
        !reconcilePersistText.startsWith('[UI_ACTION_TRIGGER]');
      const planReconcile = isOrdinaryUserTurn
        ? ((await deps.peekPlanReconcileNote?.(sessionId).catch(() => null)) ?? null)
        : null;
      const withPlanReconcile = planReconcile
        ? prependNoteToWireUserMessage(withHandoff as HandoffWireMessage, planReconcile.note)
        : withHandoff;
      const goalInactiveNote =
        (isOrdinaryUserTurn || soForReconcile.origin?.kind === 'scheduler') &&
        shouldPrependMobileClientPromptNote(normalized, sess.agentKind)
          ? ((await deps.peekGoalInactiveNote?.(sessionId).catch(() => null)) ?? null)
          : null;
      const withGoalInactiveNote = goalInactiveNote
        ? prependNoteToWireUserMessage(withPlanReconcile as HandoffWireMessage, goalInactiveNote)
        : withPlanReconcile;
      const so = (outgoingSendOpts ?? {}) as MakerSendOptions;
      const allowsMessageSourceNote = shouldPrependMobileClientPromptNote(normalized, sess.agentKind);
      const needsMessageSourceNote =
        allowsMessageSourceNote &&
        soForReconcile.persistUserMessage?.autoResume !== true &&
        Boolean(
          soForReconcile.persistUserMessage?.origin ||
          soForReconcile.persistUserMessage?.sourcePlugin ||
          soForReconcile.persistUserMessage?.sharedTaskAuthor ||
          soForReconcile.persistUserMessage?.[FORWARDED_REQUEST_RECEIPT] ||
          soForReconcile.persistUserMessage?.silentInput === true,
        );
      let sourceSendToSessionHint = dynamicSendToSessionHint;
      if (needsMessageSourceNote && !hasDynamicSendToSessionHint) {
        if (requestedSendOpts.toolsDisabled) {
          sourceSendToSessionHint = undefined;
        } else if (sess.readSendToSessionHint) {
          const freshHint = await sess.readSendToSessionHint();
          if (deps.getSession(sessionId) !== sess) {
            await cleanupRejectedMaterialization();
            throwIpcError('PRECONDITION_FAILED', 'Task runtime changed while reading message delivery capability');
          }
          sourceSendToSessionHint = attachInitiator(freshHint);
        } else {
          sourceSendToSessionHint = attachInitiator(sess.sendToSessionHint);
        }
      }
      const messageSourceNote = allowsMessageSourceNote
        ? buildWireMessageSourceNote(
            {
              origin: soForReconcile.persistUserMessage?.origin,
              sourcePlugin: soForReconcile.persistUserMessage?.sourcePlugin,
              sharedTaskAuthor: soForReconcile.persistUserMessage?.sharedTaskAuthor,
              autoReviewUserText: soForReconcile.persistUserMessage?.[FORWARDED_REQUEST_RECEIPT],
            },
            {
              visibleText: reconcilePersistText,
              autoResume: soForReconcile.persistUserMessage?.autoResume === true,
              silentTurn: soForReconcile.persistUserMessage?.silentInput === true,
              sendToSession: sourceSendToSessionHint,
            },
          )
        : null;
      const replyQuoteNote = isOrdinaryUserTurn
        ? ((await deps.readReplyQuoteNote?.(sessionId, typeof reconcilePersistContent === 'string' ? reconcilePersistContent : undefined).catch(() => null)) ?? null)
        : null;
      const withReplyQuoteNote = replyQuoteNote
        ? await prependPrivateChatContext(withGoalInactiveNote as HandoffWireMessage, replyQuoteNote, sessionId, deps.prepareSendUserMessage)
        : withGoalInactiveNote;
      const withSourceNote = messageSourceNote
        ? prependNoteToWireUserMessage(withReplyQuoteNote as HandoffWireMessage, messageSourceNote)
        : withReplyQuoteNote;
      const sourceDevice = readWireSourceDevice(so.sourceDevice);
      const allowsEnvironmentNotes = shouldPrependMobileClientPromptNote(normalized, sess.agentKind);
      const deviceInput = so[DEVICE_INPUT_ORIGIN] !== 'unknown' && !so.origin && isDeviceInputSource(so.persistUserMessage)
        && !so.persistUserMessage?.[FORWARDED_REQUEST_RECEIPT] && !so[AUTO_REVIEW_DELEGATED_CONTINUATION]
        && !so[MCP_APP_MESSAGE_GUARD];
      const mobileClientNote = allowsEnvironmentNotes && deviceInput
        ? buildClientEnvironmentNote({
            device: sourceDevice,
            host: sourceDevice ? deps.readHostDeviceIdentity?.() : undefined,
            legacyMobile: deps.isMobileClientInvoke?.() === true || so.fromMobileClient === true,
          })
        : null;
      const taskSource = await deps.readTaskSource?.(sessionId);
      const cindyMakeNote =
        taskSource === 'cindy-make' &&
        allowsEnvironmentNotes
          ? buildCindyMakeTaskNote()
          : null;
      const uiLanguage = allowsEnvironmentNotes
        ? turnUiLanguageFromSendOpts(so, deps.getResolvedMainLocale()) : null;
      const uiLanguageNote = allowsEnvironmentNotes && uiLanguage
        ? buildUiLanguageErrorNote(uiLanguage, {
            classicalStyle: turnClassicalStyleFromSendOpts(so, deps.getMainClassicalStyle()),
          })
        : null;
      const botThreadNote = allowsEnvironmentNotes
        ? ((await deps.readBotThreadNote?.(sessionId).catch(() => null)) ?? null)
        : null;
      const repeatableNotes: RepeatableWireNotes = {
        'side-chat': allowsEnvironmentNotes && taskSource === 'side-chat'
          ? SIDE_CHAT_CONTEXT : null,
        'bot-thread': botThreadNote ? JSON.stringify([botThreadNote.text, botThreadNote.imageUrls]) : null,
        'client-environment': mobileClientNote,
        'cindy-make': cindyMakeNote,
      };
      using wireNotePlan = allowsEnvironmentNotes
        ? (await deps.planRepeatableWireNotes?.(sessionId, repeatableNotes, {
            force: attachedHandoff.attached, confirmedLocal: deviceInput && so[DEVICE_INPUT_ORIGIN] === 'local',
          }) ?? null)
        : null;
      const plannedNotes = wireNotePlan?.notes ?? repeatableNotes;
      const voiceDictationNote = allowsEnvironmentNotes
        ? buildVoiceDictationInputNote(so.persistUserMessage?.voiceDictation)
        : null;
      const withVoiceDictationNote = voiceDictationNote
        ? prependNoteToWireUserMessage(withSourceNote as HandoffWireMessage, voiceDictationNote)
        : withSourceNote;
      const withMobileNote = plannedNotes['client-environment']
        ? prependNoteToWireUserMessage(withVoiceDictationNote as HandoffWireMessage, plannedNotes['client-environment'])
        : withVoiceDictationNote;
      const withCindyMakeNote = plannedNotes['cindy-make']
        ? prependNoteToWireUserMessage(withMobileNote as HandoffWireMessage, plannedNotes['cindy-make'])
        : withMobileNote;
      let outgoing = uiLanguageNote
        ? prependNoteToWireUserMessage(withCindyMakeNote as HandoffWireMessage, uiLanguageNote)
        : withCindyMakeNote;
      if (plannedNotes['side-chat']) {
        outgoing = prependNoteToWireUserMessage(outgoing as HandoffWireMessage, plannedNotes['side-chat']);
      }
      if (plannedNotes['bot-thread'] && botThreadNote) {
        outgoing = await prependPrivateChatContext(outgoing as HandoffWireMessage, botThreadNote, sessionId, deps.prepareSendUserMessage);
      }
      const pendingOwnerNote = deps.readInputHandoffOwnerNote?.(sessionId) ?? null;
      const inputHandoffOwnerNote = allowsEnvironmentNotes ? pendingOwnerNote : null;
      if (pendingOwnerNote && !allowsEnvironmentNotes) deps.inputHandoffOwnerNoteDelivered?.(sessionId);
      if (inputHandoffOwnerNote) {
        outgoing = prependNoteToWireUserMessage(outgoing as HandoffWireMessage, inputHandoffOwnerNote);
      }
      const appContext = shouldPrependMobileClientPromptNote(normalized, sess.agentKind)
        ? await deps.readMcpAppModelContext(sessionId)
        : undefined;
      if (appContext?.text) {
        outgoing = prependNoteToWireUserMessage(outgoing as HandoffWireMessage, appContext.text);
      }
      outgoing = attachSessionReferenceReadNoteToWireMessage(
        outgoing as HandoffWireMessage,
        {
          sessionReadHint: sess.sessionReadHint,
          disabled: so.toolsDisabled === true,
        },
      );
      let runtimeContext = recovery?.runtimeContext;
      if (allowsEnvironmentNotes) {
        try {
          const pending = !recovery ? deps.composeRuntimeContext?.(sessionId,
            () => runtimePluginInputText(so[AUTO_REVIEW_SOURCE_CONTENT] ?? so[MAIN_OWNED_SEND_CONTEXT]?.rawChannelText ?? message), so.signal) : undefined;
          if (pending) so.onRuntimePreparation?.();
          if (pending) runtimeContext = await pending;
          if (runtimeContext) outgoing = appendRuntimePluginContext(outgoing as HandoffWireMessage, runtimeContext);
        } catch (error) {
          await cleanupRejectedMaterialization();
          if (so.signal?.aborted) {
            return toCompatibleMakerSendResult(toDesktopSessionDispatchOutcome(
              { accepted: false, reason: 'cancelled-before-dispatch' },
              { source: 'maker-ipc', context: `SEND/${sessionId}/runtime-context` },
            ));
          }
          if (!(error instanceof RuntimePluginControlError)) throw error;
          const code = error.action === 'skip' ? 'PLUGIN_TURN_SKIPPED' : 'PLUGIN_TURN_BLOCKED';
          return toCompatibleMakerSendResult(createHostSendFailure(code, 'The selected runtime plugin stopped this reply.'));
        }
      }
      if (sess.agentKind === 'acp') {
        outgoing = defusePluginEngineWireEnvelope(
          outgoing as HandoffWireMessage,
          normalized as HandoffWireMessage,
          sess.getPluginEngineCommandNames?.(),
        );
      }
      const assertAppCurrent = so[MCP_APP_MESSAGE_GUARD] || appContext?.text
        ? async () => {
            await so[MCP_APP_MESSAGE_GUARD]?.();
            await appContext?.assertCurrent();
          }
        : undefined;
      const meta = await deps.getSessionMeta(sessionId).catch(() => null);
      let persistUserMessage = readPersistUserMessageOption(so);
      const sharedTaskAuthor = persistUserMessage?.sharedTaskAuthor ?? readSharedTaskReplayAuthor(so);
      const startCardReply = so[FEISHU_CARD_REPLY] && persistUserMessage && typeof persistUserMessage.content === 'string'
        ? await (await import('../hook-control/taskCards.js')).prepareFeishuCardReply(sessionId, persistUserMessage.clientId, persistUserMessage.content, so[FEISHU_CARD_REPLY])
        : so.peerInbox
          ? observePeerInboxReply(sessionId, so.peerInbox.messageId, so.peerInbox.claimClientId ?? persistUserMessage?.clientId)
          : undefined;
      const additionalPersistRows = (requestedSendOpts[QUEUED_TURN_BATCH] ?? [])
        .flatMap(row => {
          const parsed = readPersistUserMessageOption({ persistUserMessage: row });
          return parsed ? [parsed] : [];
        });
      const persistedBatchRows = new Set<string>();
      const headBatchClientId = persistUserMessage?.clientId;
      const directDesktopContext = readDesktopQueueSendContext(persistUserMessage, so);
      let mainOwnedSendContext = so[MAIN_OWNED_SEND_CONTEXT] ?? directDesktopContext;
      const trustedUserText = typeof so[AUTO_REVIEW_SOURCE_CONTENT] === 'string'
        ? so[AUTO_REVIEW_SOURCE_CONTENT] as string
        : mainOwnedSendContext?.origin.kind === 'desktop' ? mainOwnedSendContext.rawChannelText : undefined;
      const autoReviewSourceContent = so[AUTO_REVIEW_SOURCE_CONTENT]
        ?? (typeof normalized === 'string' ? normalized : normalized.content) as UserMessage['content'];
      let restoredAutoReviewIntent = sharedTaskAuthor || (so.channelGuestInput && trustedUserText === '')
        ? '' : so[AUTO_REVIEW_USER_INTENT];
      const plannedModes = createOpts as Partial<CreateOpts> | undefined;
      const scheduledOrigin = so.origin?.kind === 'scheduler' && !isIndependentSchedulerOrigin(so.origin) ? so.origin : undefined;
      const expectedScheduledModes = scheduledOrigin ? routinePermissionSnapshot(undefined, {
        permissionMode: plannedModes?.permissionMode ?? sess.stablePermissionModeState?.mode,
        planModeEnabled: plannedModes?.planMode ?? effectiveRoutineLivePlanMode(sess),
      }) : null;
      let latestScheduledModes: { permissionMode: unknown; planModeEnabled: unknown } | null = null;
      const assertScheduledModes = () => {
        const current = routinePermissionSnapshot(sess, latestScheduledModes);
        if (!current || deps.getSession(sessionId) !== sess
          || current.permissionMode !== expectedScheduledModes?.permissionMode
          || current.planMode !== expectedScheduledModes?.planMode) {
          recovery?.onScheduledModesChanged();
          throwIpcError('PRECONDITION_FAILED', 'Scheduled task modes changed before vendor dispatch');
        }
      };
      const resolveScheduledIntent = scheduledOrigin ? async () => {
        const routineIntent = teammateRoutineReviewIntent(scheduledOrigin.scheduleId, reconcilePersistText);
        let history: AutoReviewHistory = [];
        if (routineIntent === undefined) {
          try {
            history = await deps.readAutoReviewHistory?.(sessionId) ?? [];
          } catch {
            deps.log.warn('auto-review continuation history unavailable', { sessionId });
          }
        }
        latestScheduledModes = await deps.readScheduledPermissions?.(sessionId) ?? null;
        assertScheduledModes();
        return routineIntent ?? restoreAutoReviewUserIntent(history);
      } : undefined;
      if (resolveScheduledIntent) restoredAutoReviewIntent = undefined;
      const forwardedReceipt = persistUserMessage?.[FORWARDED_REQUEST_RECEIPT];
      const hasInterruptedReceipt =
        so[AUTO_REVIEW_INTERRUPTED_CONTINUATION] === true
        || (typeof forwardedReceipt === 'object'
          && forwardedReceipt !== null
          && forwardedReceipt.kind === 'delegated-continuation'
          && forwardedReceipt.interrupted === true);
      const interruptedTurnContinuation = !so.origin
        && !so.feishuGuestScope
        && !so.peerInbox
        && !so.channelGuestInput
        && !persistUserMessage?.sourcePlugin
        && !sharedTaskAuthor
        && !persistUserMessage?.botTaskCoordination
        && hasInterruptedReceipt;
      let applyInterruptedScope = false;
      let rejectTaskReceiptContinuation = false;
      if (!resolveScheduledIntent && restoredAutoReviewIntent === undefined && so[AUTO_REVIEW_DELEGATED_CONTINUATION]
        && (!mainOwnedSendContext || mainOwnedSendContext.origin.kind === 'desktop')) {
        const history = await deps.readAutoReviewHistory?.(sessionId) ?? [];
        if (interruptedTurnContinuation) {
          const restored = restoreInterruptedContinuationScope(history);
          restoredAutoReviewIntent = restored.intent;
          applyInterruptedScope = Boolean(deps.readAutoReviewHistory) && (restored.intent === '' || restored.scoped);
        } else {
          rejectTaskReceiptContinuation = delegatedReceiptRejected(history, forwardedReceipt, sessionId);
          restoredAutoReviewIntent = restoreDelegatedAutoReviewIntent(history, forwardedReceipt, sessionId);
        }
      }
      if (!resolveScheduledIntent && restoredAutoReviewIntent === undefined && isOrdinaryUserTurn && trustedUserText !== undefined
        && (!mainOwnedSendContext || mainOwnedSendContext.origin.kind === 'desktop')) {
        let history: AutoReviewHistory = [];
        try {
          history = await deps.readAutoReviewHistory?.(sessionId) ?? [];
        } catch {
          deps.log.warn('auto-review user history unavailable', { sessionId });
        }
        const unverifiedInput = persistUserMessage !== null
          && Object.hasOwn(persistUserMessage, AUTO_REVIEW_SOURCE_CONTENT)
          && persistUserMessage[AUTO_REVIEW_SOURCE_CONTENT] === undefined;
        const currentContent = persistUserMessage?.content ?? { text: trustedUserText };
        restoredAutoReviewIntent = restoreAutoReviewUserIntent(history, {
          clientId: persistUserMessage?.clientId ?? '',
          content: currentContent,
          authoredText: trustedUserText,
          discardEarlier: (unverifiedInput || isUntrustedInputSource(persistUserMessage) || isUntrustedInputSource(so))
            && readAutoReviewUserText(currentContent) === null,
        });
        if (
          !sharedTaskAuthor &&
          !persistUserMessage?.sourcePlugin &&
          !so.feishuGuestScope &&
          !so.peerInbox &&
          !so.channelGuestInput
        ) {
          const composerQuotes = mergeAutoReviewQuotedMessages(
            undefined,
            [persistUserMessage, ...additionalPersistRows]
              .filter((row): row is NonNullable<typeof persistUserMessage> =>
                Boolean(row && !row.sharedTaskAuthor && !row.sourcePlugin))
              .flatMap((row) => extractAutoReviewComposerQuotes(row.content)),
          );
          if (mainOwnedSendContext?.autoReviewReferences) {
            if (composerQuotes.length > 0) {
              const mergedQuotedMessages = mergeAutoReviewQuotedMessages(
                mainOwnedSendContext.autoReviewReferences.quotedMessages,
                composerQuotes,
              );
              const mergedRefs = projectAutoReviewUserReferences({
                ...mainOwnedSendContext.autoReviewReferences,
                ...(mergedQuotedMessages.length > 0 ? { quotedMessages: mergedQuotedMessages } : {}),
              });
              if (mergedRefs) {
                restoredAutoReviewIntent = withAutoReviewUserReferences(
                  restoredAutoReviewIntent,
                  mergedRefs,
                );
                mainOwnedSendContext = {
                  ...mainOwnedSendContext,
                  autoReviewReferences: mergedRefs,
                };
              }
            }
          } else {
            const desktopRefs = extractDesktopAutoReviewReferences(
              normalized,
              persistUserMessage?.content,
              trustedUserText.trim().length === 0,
              composerQuotes,
            );
            if (desktopRefs) {
              restoredAutoReviewIntent = withAutoReviewUserReferences(
                restoredAutoReviewIntent,
                desktopRefs,
              );
            }
          }
        }
      }
      const topLevelClearBoundary = normalizeExpectedClearBoundary(so.expectedClearBoundaryMs);
      const topLevelInputGeneration = normalizeExpectedInputGeneration(so.expectedInputGeneration);
      if (
        persistUserMessage &&
        ((persistUserMessage.expectedClearBoundaryMs === undefined &&
          topLevelClearBoundary !== undefined) ||
          (persistUserMessage.expectedInputGeneration === undefined &&
            topLevelInputGeneration !== undefined))
      ) {
        persistUserMessage = {
          ...persistUserMessage,
          ...(persistUserMessage.expectedClearBoundaryMs === undefined &&
          topLevelClearBoundary !== undefined
            ? { expectedClearBoundaryMs: topLevelClearBoundary }
            : {}),
          ...(persistUserMessage.expectedInputGeneration === undefined &&
          topLevelInputGeneration !== undefined
            ? { expectedInputGeneration: topLevelInputGeneration }
            : {}),
        };
      }
      const finalFenceOverrides: Record<string, unknown> = {};
      if (
        topLevelClearBoundary === undefined &&
        persistUserMessage?.expectedClearBoundaryMs !== undefined
      ) {
        finalFenceOverrides.expectedClearBoundaryMs = persistUserMessage.expectedClearBoundaryMs;
      }
      if (
        topLevelInputGeneration === undefined &&
        persistUserMessage?.expectedInputGeneration !== undefined
      ) {
        finalFenceOverrides.expectedInputGeneration = persistUserMessage.expectedInputGeneration;
      }
      const finalFenceSendOpts =
        Object.keys(finalFenceOverrides).length > 0 &&
        outgoingSendOpts &&
        typeof outgoingSendOpts === 'object'
          ? { ...(outgoingSendOpts as Record<string, unknown>), ...finalFenceOverrides }
          : Object.keys(finalFenceOverrides).length > 0
            ? finalFenceOverrides
            : outgoingSendOpts;
      let staleUserMessageRewound = false;
      const rewindPersistedUserMessageAfterClearIfStale = async (): Promise<void> => {
        const persistedUserMessage = persistUserMessage;
        const expectedClearBoundaryMs = persistedUserMessage?.expectedClearBoundaryMs;
        if (
          !persistedUserMessage ||
          !userMessagePersisted ||
          staleUserMessageRewound ||
          expectedClearBoundaryMs === undefined ||
          !deps.isClearBoundaryCurrent ||
          deps.isClearBoundaryCurrent(
            sessionId,
            expectedClearBoundaryMs,
            persistedUserMessage.expectedInputGeneration,
          )
        ) {
          return;
        }
        staleUserMessageRewound = true;
        try {
          for (const clientId of new Set([persistedUserMessage.clientId, ...persistedBatchRows])) {
            await deps.rewindPersistedUserMessageAfterClear?.(sessionId, clientId);
          }
        } catch (err) {
          deps.log.warn('send: stale user row rewind after clear failed', {
            sessionId,
            clientId: persistedUserMessage.clientId,
            err: err instanceof Error ? err.message : String(err),
          });
        }
      };
      const directPreDispatchHook = persistUserMessage ? null : deps.beforeDispatchDirectUserTurn;
      let directPreDispatchHookStarted = false;
      let userPromptPreviewSessionId: string | null = null;
      let userPromptPreviewClientId: string | null = null;
      const userPromptPreviewClientIds: string[] = [];
      const reconnectInput = requestedSendOpts.reconnectRecovery;
      const reopenQuotaNativeId = !recovery && reconnectInput?.reopenQuota ? liveSharedClaudeNativeId(sess) : undefined;
      const capturedLiveQuota = reconnectInput?.liveQuota;
      const liveQuotaNativeId = capturedLiveQuota?.session === sess && capturedLiveQuota.nativeId === liveSharedNativeId(sess)
        ? capturedLiveQuota.nativeId : undefined;
      let reconnect: CapturedSharedReconnectRecovery | undefined;
      if (!recovery && createOpts && persistUserMessage && reconnectInput && reconnectInput.canCapture?.(sess) !== false) {
        if (capturedLiveQuota) {
          if (liveQuotaNativeId) reconnect = capturedLiveQuota.recovery;
        } else if (reopenQuotaNativeId) {
          reconnect = deps.captureSharedReconnectRecovery?.(sess, true);
        } else if (!reconnectInput.liveQuotaOnly) {
          reconnect = deps.captureSharedReconnectRecovery?.(sess);
        }
      }
      const sendEvidence: SharedReconnectSendEvidence | undefined = recovery?.observeSend?.evidence ?? (reconnect
        && (liveQuotaNativeId || reopenQuotaNativeId || reconnectInput?.onUndispatchedFailure)
        ? {
            handedToTransport: false,
            ...(reopenQuotaNativeId ? {
              captureReopenQuota: true as const,
              onReopenQuotaOfferCaptured: () => {
                if (reconnectInput?.isCurrent() && reconnect?.isCurrent()) reconnectInput.setReopenQuotaOfferCaptured?.(true);
              },
            } : {}),
            ...(liveQuotaNativeId ? { captureLiveQuota: 'initial' as const } : {}),
          } : undefined);
      const replacementEvidence: SharedReconnectSendEvidence = { handedToTransport: false };
      let replacementDispatched = false;
      let reconnectDisposed = false;
      const disposeReconnect = () => {
        if (reconnectDisposed) return;
        reconnectDisposed = true;
        if (reopenQuotaNativeId) reconnectInput?.setReopenQuotaOfferCaptured?.(false);
        if (!capturedLiveQuota) reconnect?.dispose();
      };
      let completion: { result: DesktopMakerSendResult } | { error: unknown };
      let originalFailure: { error: unknown } | undefined;
      try {
        let cindyLearnInvocation: CindyLearnInvocationGrant | null = null;
        if (persistUserMessage && deps.captureCindyLearnInvocation) {
          try {
            cindyLearnInvocation = await deps.captureCindyLearnInvocation(
              sess,
              persistUserMessage.content,
              extractIpcUserMessageText(normalized),
            );
          } catch (err) {
            deps.log.warn('send: Learn Skill winner capture failed', {
              sessionId,
              err: err instanceof Error ? err.message : String(err),
            });
          }
        }
        const interruptedAckAt = Math.max(0, Date.now() - 1);
        const retryTranscriptUserEntryId = sess.agentKind === 'pi' && so.retryUserClientId
          ? await deps.readPiUserEntry?.(sessionId, so.retryUserClientId)
          : undefined;
        const transcriptUserClientId = persistUserMessage?.clientId
          ?? (so[PI_CACHE_RECOVERY_EXPECTATION] ? so.retryUserClientId : undefined);
        const assertRetryCurrent = () => {
          if (!retryCurrent()) throw new Error('Session route changed before ACP startup retry');
          assertCodexReadRetryDispatchable?.();
        };
        const assertActiveAfterLockBailout = requestedSendOpts[STARTED_WITH_SEND_LOCK] === true && deps.assertSessionActiveForSend
          ? async () => {
              if (!isSendToSessionLockHeldByCurrentCall(sessionId)) {
                await deps.assertSessionActiveForSend?.(sessionId);
              }
            }
          : undefined;
        const beforeProviderStart = recovery || deps.beforeProviderStart || assertActiveAfterLockBailout || retryGeneration !== undefined
          ? async () => {
              so.signal?.throwIfAborted();
              await assertAppCurrent?.();
              recovery?.assertCurrent();
              assertRetryCurrent();
              await assertActiveAfterLockBailout?.();
              await deps.beforeProviderStart?.(sessionId, finalFenceSendOpts);
              so.signal?.throwIfAborted();
              await assertAppCurrent?.();
              recovery?.assertCurrent();
              assertRetryCurrent();
              await assertActiveAfterLockBailout?.();
            }
          : assertAppCurrent;
        const withInputPolicy = (dispatch: Parameters<typeof withImTurnPermissions>[1]) => {
          if (so.peerInbox) {
            const imSession = getImMaker().getSession(sessionId);
            if (!imSession || imSession !== sess) throw new Error('PEER_INBOX_SESSION_UNAVAILABLE');
            return withImTurnPermissions({ session: imSession, policy: createPeerInboxTurnPermissionPolicy(so.peerInbox.messageId) }, dispatch);
          }
          if (so.feishuGuestScope) {
            const imSession = getImMaker().getSession(sessionId);
            if (!imSession || imSession !== sess) throw new Error('CARD_SESSION_UNAVAILABLE');
            const policy = createFeishuGroupTurnPermissionPolicy(persistUserMessage?.clientId ?? sessionId, false, so.feishuGuestScope);
            if (!policy) throw new Error('FEISHU_GUEST_POLICY_UNAVAILABLE');
            return withImTurnPermissions({ session: imSession, policy }, dispatch);
          }
          if (sharedTaskAuthor) {
            const guestDispatch = withSharedGuestTurn(sess, dispatch);
            if (canAttachSharedGuestMemoryPolicy(sess)) {
              return withConfirmedSharedGuestMemory(sess, guestDispatch)({
                turnPermissionPolicy: resolveSharedTaskGuestTurnPermissionPolicy(),
              });
            }
            return withBlockedSharedGuestMemory(sess, guestDispatch);
          }
          return withTelegramQuestionPolicy(so[TELEGRAM_QUESTION_ORIGIN], sess, dispatch);
        };
        const rosterNote = readKnownOrcaSessionRole(sess.id) === 'lead' && allowsEnvironmentNotes && !startsWithSlashCommand &&
          !isPureControlSlashCommand(normalized as HandoffWireMessage) &&
          !persistUserMessage?.autoResume && !so.persistUserMessage?.automaticReplaySourceClientId &&
          (!recovery || !!recovery.liveQuotaNativeId) && !so.retryUserClientId && !sharedTaskAuthor &&
          !so[PI_CACHE_RECOVERY_EXPECTATION] &&
          !acceptedAttachmentReplay(requestedSendOpts) && persistUserMessage?.delivery !== 'steer' &&
          !reconcilePersistText.startsWith('[UI_ACTION_TRIGGER]') &&
          (extractIpcUserMessageText(normalized).trim().length > 0 || reconcileHasAttachments ||
            messageContainsImage(normalized, persistUserMessage?.content))
          ? await deps.planOrcaRosterNote(sessionId)
          : null;
        const vendorInput = rosterNote
          ? prependNoteToWireUserMessage(outgoing as HandoffWireMessage, rosterNote.note)
          : outgoing;
        const send = () => withInputPolicy(questionOptions => {
          const resolvedOriginKind = (so.origin ?? so[TELEGRAM_QUESTION_ORIGIN] ?? persistUserMessage?.origin)?.kind;
          const executionActor = resolveExecutionActorFromTurnContext({
            sessionId,
            sharedTaskGuest: Boolean(sharedTaskAuthor),
            peerInboxGuest: Boolean(so.peerInbox),
            feishuGuest: Boolean(so.feishuGuestScope),
            channelGuest: so.channelGuestInput === true,
            turnPolicyRequesterAuthority: questionOptions?.turnPermissionPolicy?.autoReviewContext?.requesterAuthority,
            originKind: typeof resolvedOriginKind === 'string' ? resolvedOriginKind : undefined,
            autoResume: persistUserMessage?.autoResume === true,
            sourcePlugin: Boolean(persistUserMessage?.sourcePlugin),
            forwardedRequest: Boolean(persistUserMessage?.[FORWARDED_REQUEST_RECEIPT]),
            fromMobileClient: so.fromMobileClient === true,
          });
          return sess.send(vendorInput as never, {
          ...questionOptions,
          executionActor,
          ...(retryTranscriptUserEntryId ? { retryTranscriptUserEntryId } : {}),
          ...(beforeProviderStart ? { beforeProviderStart } : {}),
          ...(assertAppCurrent || deps.assertQuotaContinuation
            ? {
                resolveAutoReviewUserIntent: async () => {
                  const intent = resolveScheduledIntent
                    ? await resolveScheduledIntent()
                    : restoredAutoReviewIntent ?? (so[MCP_APP_MESSAGE_GUARD]
                      ? restoreAutoReviewUserIntent([])
                      : undefined);
                  if (scheduledOrigin) await deps.assertScheduledDispatchRoute?.(sessionId);
                  await assertAppCurrent?.();
                  await deps.assertQuotaContinuation?.(sessionId, finalFenceSendOpts);
                  return intent;
                },
              }
            : resolveScheduledIntent ? { resolveAutoReviewUserIntent: async () => {
                const intent = await resolveScheduledIntent();
                await deps.assertScheduledDispatchRoute?.(sessionId);
                return intent;
              } } : {}),
          [AUTO_REVIEW_SOURCE_CONTENT]: autoReviewSourceContent,
          ...(so[AUTO_REVIEW_DELEGATED_CONTINUATION] && !applyInterruptedScope && !rejectTaskReceiptContinuation && !resolveScheduledIntent && restoredAutoReviewIntent !== ''
            ? { [AUTO_REVIEW_DELEGATED_CONTINUATION]: true as const }
            : {}),
          ...(so[INHERITED_CAPABILITY_SELECTION] !== undefined
            ? { [INHERITED_CAPABILITY_SELECTION]: so[INHERITED_CAPABILITY_SELECTION] }
            : {}),
          ...(cindyLearnInvocation
            ? {
                [PINNED_SKILL_INVOCATION]: {
                  name: 'learn',
                  path: cindyLearnInvocation.resolvedSkillPath,
                },
              }
            : {}),
          ...(restoredAutoReviewIntent !== undefined
            ? { [AUTO_REVIEW_USER_INTENT]: restoredAutoReviewIntent }
            : {}),
          logTitle: meta?.title,
          messageUuid: so.messageUuid,
          userName: so.userName,
          throwOnStartFailure: so.throwOnStartFailure,
          ...(so[REPORT_UNKNOWN_TURN_OUTCOME] && sess.agentKind === 'codex' && !sess.agentDeviceId && !sess.remoteHostId
            ? { [REPORT_UNKNOWN_TURN_OUTCOME]: true as const } : {}),
          ...(so.toolsDisabled === true ? { toolsDisabled: true } : {}),
          turnAttemptToken: so.turnAttemptToken,
          signal: so.signal,
          [ASYNC_QUESTION_ANSWER]: so[ASYNC_QUESTION_ANSWER],
          [PI_CACHE_RECOVERY_EXPECTATION]: so[PI_CACHE_RECOVERY_EXPECTATION],
          ...(so[MODEL_REQUEST_CONTROL] ? { [MODEL_REQUEST_CONTROL]: so[MODEL_REQUEST_CONTROL] } : {}),
          onTurnReserved: channelTurnReservation(sess, so[HOST_WAKE_ROUTE] ?? channelTurnSourceFor(
            persistUserMessage?.origin,
            persistUserMessage?.botTaskCoordination !== undefined,
          ), so.onSchedulerRetryDispatching ? generation => {
            reservedRetryGeneration = generation;
            so.onVendorTurnReserved?.(generation);
          } : so.onVendorTurnReserved, channelReplyRequestFor(persistUserMessage?.[FORWARDED_REQUEST_RECEIPT]) ?? scheduledChannelReplyRequest(persistUserMessage?.origin)),
          origin: so.origin ?? so[TELEGRAM_QUESTION_ORIGIN],
          ...(mainOwnedSendContext
            ? { [MAIN_OWNED_SEND_CONTEXT]: mainOwnedSendContext }
            : {}),
          ...(typeof (createOpts as { planMode?: unknown } | undefined)?.planMode === 'boolean'
            ? { planMode: (createOpts as { planMode: boolean }).planMode }
            : {}),
          ...((createOpts as { preservePlanMode?: unknown } | undefined)?.preservePlanMode === true
            ? { preservePlanMode: true }
            : {}),
          ...(sess.agentKind === 'pi' &&
          transcriptUserClientId &&
          deps.linkPiUserEntry
            ? {
                onTranscriptUserEntry: async (piEntryId: string) => {
                  try {
                    const linked = await deps.linkPiUserEntry?.(
                      sessionId,
                      transcriptUserClientId,
                      piEntryId,
                    );
                    if (linked === false) {
                      deps.log.warn('send: Pi transcript entry target row missing', {
                        sessionId,
                        clientId: transcriptUserClientId,
                        piEntryId,
                      });
                    }
                  } catch (err) {
                    deps.log.warn('send: Pi transcript entry link failed (non-fatal)', {
                      sessionId,
                      clientId: transcriptUserClientId,
                      piEntryId,
                      err: err instanceof Error ? err.message : String(err),
                    });
                  }
                },
              }
            : {}),
          onAccepted: persistUserMessage
            ? async (signal) => {
              assertRetryCurrent();
              for (const row of [persistUserMessage, ...additionalPersistRows]) {
                const persistUserMessage = row;
                const rowAuthoredText = Object.hasOwn(row, AUTO_REVIEW_SOURCE_CONTENT)
                  ? row[AUTO_REVIEW_SOURCE_CONTENT] ?? readDesktopQueueSendContext(row, so)?.rawChannelText
                  : additionalPersistRows.length > 0
                    ? readDesktopQueueSendContext(row, so)?.rawChannelText
                    : trustedUserText;
                if (!recovery && !alreadyPersistedUserMessage) persistUserMessage.onPersisting?.();
                if (!persistUserMessage.botTaskCoordination) {
                  const previewOrigin = persistUserMessage.origin ?? so.origin;
                  deps.previewUserPrompt?.(sess, persistUserMessage.content, {
                    source: 'maker_send:onPersisting',
                    clientId: persistUserMessage.clientId,
                    ...(previewOrigin?.kind === 'scheduler' ? { origin: previewOrigin as NonNullable<MakerSendOptions['origin']> } : {}),
                  });
                  userPromptPreviewSessionId = sessionId;
                  userPromptPreviewClientId = persistUserMessage.clientId;
                  userPromptPreviewClientIds.push(userPromptPreviewClientId);
                }
                try {
                  if (!recovery && !alreadyPersistedUserMessage) {
                    const dispatchRoute = deps.readDispatchRoute?.(
                      sess,
                      (persistUserMessage.origin ?? so.origin)?.kind === 'scheduler',
                    );
                    await deps.createDbMessage(
                    sessionId,
                    {
                      clientId: persistUserMessage.clientId,
                      role: 'user',
                      content: persistUserMessage.content,
                      agentMeta: {
                        ...(dispatchRoute ? { dispatchRoute } : {}),
                        ...(persistUserMessage.botTaskCoordination ? { botTaskCoordinationInput: persistUserMessage.botTaskCoordination } : {}),
                        ...(persistUserMessage.sharedTaskAuthor ? { sharedTaskAuthor: persistUserMessage.sharedTaskAuthor } : {}),
                        ...(so.feishuGuestScope && !additionalPersistRows.includes(row) ? { feishuGuestScope: so.feishuGuestScope } : {}),
                        ...(so.peerInbox && !additionalPersistRows.includes(row) ? { peerInbox: so.peerInbox } : {}),
                        ...(so.channelGuestInput && !additionalPersistRows.includes(row) ? { channelGuestInput: true } : {}),
                        ...(persistUserMessage.silentInput ? { silentInput: true } : {}),
                        ...(allowsEnvironmentNotes && persistUserMessage.voiceDictation === true
                          ? { voiceDictation: true }
                          : {}),
                        ...(sourceDevice ? { sourceDevice } : {}),
                        ...(persistUserMessage.sourcePlugin ? { sourcePlugin: persistUserMessage.sourcePlugin } : {}),
                        ...(additionalPersistRows.includes(row) ? {} : { uuid: so.messageUuid }),
                        ...(additionalPersistRows.length ? { queuedBatchHeadClientId: headBatchClientId } : {}),
                        ...(scheduledOrigin
                          ? { autoReviewUserText: { kind: 'scheduled-continuation' } }
                          : persistUserMessage[FORWARDED_REQUEST_RECEIPT]
                            ? {
                                autoReviewUserText: interruptedTurnContinuation
                                  && typeof persistUserMessage[FORWARDED_REQUEST_RECEIPT] === 'object'
                                  && persistUserMessage[FORWARDED_REQUEST_RECEIPT].kind === 'delegated-continuation'
                                  ? { ...persistUserMessage[FORWARDED_REQUEST_RECEIPT], interrupted: true }
                                  : persistUserMessage[FORWARDED_REQUEST_RECEIPT],
                              }
                            : so[AUTO_REVIEW_DELEGATED_CONTINUATION]
                              ? {
                                  autoReviewUserText: interruptedTurnContinuation
                                    ? { kind: 'delegated-continuation', interrupted: true }
                                    : { kind: 'delegated-continuation' },
                                }
                            : rowAuthoredText !== undefined ? { autoReviewUserText: rowAuthoredText } : {}),
                        sdkSessionId: persistUserMessage.sdkSessionId,
                        ...(persistUserMessage.delivery
                          ? { delivery: persistUserMessage.delivery }
                          : {}),
                        ...(persistUserMessage.autoResume ? { autoResume: true } : {}),
                        ...(persistUserMessage.autoResumeInfo
                          ? { autoResumeInfo: persistUserMessage.autoResumeInfo }
                          : {}),
                        ...(persistUserMessage.recoveryCheckpoint
                          ? { recoveryCheckpoint: persistUserMessage.recoveryCheckpoint }
                          : {}),
                        ...(persistUserMessage.agentFacingWireContent
                          ? { agentFacingWireContent: persistUserMessage.agentFacingWireContent }
                          : {}),
                        ...(cindyLearnInvocation && !additionalPersistRows.includes(row)
                          ? { cindyLearnInvocation }
                          : {}),
                        ...((persistUserMessage.origin ?? so.origin)
                          ? { origin: persistUserMessage.origin ?? so.origin }
                          : {}),
                      },
                    },
                    reconnect || persistUserMessage.shouldBroadcast ||
                      persistUserMessage.expectedClearBoundaryMs !== undefined
                      ? {
                          ...(reconnect ? { ownReconnectRecoverySignal: reconnect.ownerSignal ?? reconnect.signal } : {}),
                          ...(persistUserMessage.shouldBroadcast
                            ? { shouldBroadcast: persistUserMessage.shouldBroadcast }
                            : {}),
                          ...(persistUserMessage.expectedClearBoundaryMs !== undefined
                            ? {
                                expectedClearBoundaryMs: persistUserMessage.expectedClearBoundaryMs,
                              }
                            : {}),
                        }
                      : undefined,
                  );
                  }
                } catch (err) {
                  persistUserMessage.onPersistFailed?.();
                  throw err;
                }
                userMessagePersisted = true;
                persistedBatchRows.add(persistUserMessage.clientId);
                await rewindPersistedUserMessageAfterClearIfStale();
                const attachments = replayFiles && !additionalPersistRows.length && !recovery && !alreadyPersistedUserMessage &&
                  typeof persistUserMessage.content === 'string'
                  ? { sessionId, clientId: persistUserMessage.clientId, content: persistUserMessage.content, bySource: replayFiles }
                  : undefined;
                await persistUserMessage.onPersisted?.(signal, attachments);
              }
              }
            : directPreDispatchHook ? async (signal) => {
                await directPreDispatchHook(sessionId, signal);
                directPreDispatchHookStarted = true;
              } : undefined,
          onDispatching: () => {
            assertRetryCurrent();
            recovery?.assertCurrent();
            if (resolveScheduledIntent) assertScheduledModes();
            const original = so.directSessionRecovery;
            if (original && (original.permissionMode !== sess.stablePermissionModeState?.mode
              || original.planMode !== sess.stablePlanModeState?.enabled)) {
              throwIpcError('PRECONDITION_FAILED', 'Task permissions changed before direct session recovery');
            }
            if (persistUserMessage?.shouldBroadcast && !persistUserMessage.shouldBroadcast()) {
              throwIpcError(
                'PRECONDITION_FAILED',
                'REMOTE_OPTIMISTIC_INPUT_SUPERSEDED: input preparation was superseded',
              );
            }
            deps.assertBeforeVendorDispatch?.(sessionId, finalFenceSendOpts, !!scheduledOrigin);
            const batchAttempt = requestedSendOpts[QUEUED_TURN_BATCH_ATTEMPT];
            if (batchAttempt) batchAttempt.handedToVendor = true;
            recovery?.onDispatching();
            if (persistUserMessage?.clientId) {
              deps.onModelDispatched?.(sessionId, persistUserMessage.clientId);
              for (const row of additionalPersistRows) deps.onModelDispatched?.(sessionId, row.clientId);
            }
            if (startCardReply) cancelCardReply = startCardReply(sess);
            cancelQuestionReply = activateTelegramQuestionReply(so[TELEGRAM_QUESTION_ORIGIN], sess, persistUserMessage?.clientId) || undefined;
            dispatchProductTurn?.();
            const desktopUser = mainOwnedSendContext?.origin.kind === 'desktop' ||
              (!!persistUserMessage?.clientId && !so.origin && !so.fromMobileClient);
            if (!persistUserMessage?.autoResume && desktopUser) deps.onUserProviderDispatch?.(sess.id);
            if (sess.agentKind === 'pi' && so.origin?.kind !== 'scheduler' && !persistUserMessage?.autoResume &&
                (mainOwnedSendContext ? ['desktop', 'im'].includes(mainOwnedSendContext.origin.kind) : !!persistUserMessage?.clientId)) {
              deps.onManualPiDispatch?.(sess.id);
            }
            if (userPromptPreviewSessionId) {
              for (const clientId of userPromptPreviewClientIds) deps.dispatchUserPromptPreview?.(userPromptPreviewSessionId, clientId);
            }
            if (reservedRetryGeneration !== undefined) {
              undoSchedulerRetryDispatch = so.onSchedulerRetryDispatching?.({
                sessionInstanceId: sess.instanceId, turnGeneration: reservedRetryGeneration,
              });
            }
            providerDispatchStarted = true;
          },
          onProviderDispatch: () => {
            awaitingSendAck = true;
            providerDispatchRejected = false;
            deps.onProviderDispatch?.(sessionId);
          },
          onProviderDispatchRejected: (message?: string) => {
            providerDispatchRejected = true;
            deps.onProviderDispatchRejected?.(sessionId, message);
          },
        });
        });
        setSendToSessionLockStage(sessionId, 'send-to-provider');
        const sendResult = await (recovery?.observeSend ? recovery.observeSend.run(send)
          : reconnect ? reconnect.captureOffer(send, sendEvidence, reconnectInput?.liveQuotaOnly) : send());
        if (sendEvidence?.liveQuotaRejection) throw sendEvidence.liveQuotaRejection.error;
        if (sendEvidence?.failure?.kind === 'unconfirmed') throw sendEvidence.failure.error;
        if (sendResult.accepted) {
          wireNotePlan?.commit();
          rosterNote?.accept();
        } else if (awaitingSendAck && !providerDispatchRejected && sendResult.reason === 'cancelled-before-dispatch' && !sendEvidence?.failure) {
          wireNotePlan?.markDeviceUncertain();
        } else {
          wireNotePlan?.[Symbol.dispose]();
        }
        if (sendResult.accepted) recovery?.onDispatched?.();
        if (inputHandoffOwnerNote && sendResult.accepted) deps.inputHandoffOwnerNoteDelivered?.(sessionId);
        sendAccepted = sendResult.accepted;
        const batchAttempt = requestedSendOpts[QUEUED_TURN_BATCH_ATTEMPT];
        if (batchAttempt && sendAccepted) batchAttempt.accepted = true;
        if (sendAccepted) {
          appContext?.consume();
          cleanupAfterAcceptance?.();
          await cleanupAcceptedNonPersistedMaterialization();
        } else {
          await rewindPersistedUserMessageAfterClearIfStale();
          await cleanupRejectedMaterialization();
        }
        if (sendResult.accepted) {
          try {
            await deps.ackInterruptedTurnDispatched?.(sessionId, interruptedAckAt);
          } catch (err) {
            deps.log.warn('send: interrupted-turn dispatch ack failed', {
              sessionId,
              err: err instanceof Error ? err.message : String(err),
            });
          }
          if (pendingHandoff !== null) deps.consumePendingHandoff?.(sessionId);
        }
        if (workdirRecoveryNote && sendResult.accepted) {
          deps.consumeWorkingDirectoryRecoveryNote?.(sessionId, workdirRecoveryNote);
        }
        if (planReconcile?.sealedTurnId && sendResult.accepted) {
          try {
            await deps.consumeSealedPlanReconcileNote?.(sessionId, planReconcile.sealedTurnId);
          } catch (err) {
            deps.log.warn('send: completed plan guard consume failed', {
              sessionId,
              turnId: planReconcile.sealedTurnId,
              err: err instanceof Error ? err.message : String(err),
            });
          }
        }
        if (userPromptPreviewSessionId && userPromptPreviewClientId) {
          if (sendResult.accepted) {
            for (const clientId of userPromptPreviewClientIds) deps.commitUserPromptPreview?.(userPromptPreviewSessionId, clientId);
          } else {
            for (const clientId of userPromptPreviewClientIds) deps.rollbackUserPromptPreview?.(
              userPromptPreviewSessionId,
              clientId,
              'maker_send:not-dispatched',
            );
          }
        }
        if (directPreDispatchHookStarted && !sendResult.accepted) {
          deps.onUndispatchedDirectUserTurn?.(sessionId);
        }
        completion = { result: toCompatibleMakerSendResult(
          toDesktopSessionDispatchOutcome(sendResult, {
            source: 'maker-ipc',
            context: `SEND/${sessionId}/send`,
          }),
        ) };
      } catch (error) {
        const failure = sendEvidence?.failure;
        const resumeRefused = isUndeliveredResumeRefusal(error);
        const uncertain = failure ? failure.kind === 'unconfirmed' : awaitingSendAck && !resumeRefused &&
          !(error instanceof TurnDispatchRejectedError) && !isUndispatchedRemoteInput(error);
        if (uncertain) {
          wireNotePlan?.markDeviceUncertain();
        } else {
          wireNotePlan?.[Symbol.dispose]();
        }
        const unconfirmed = failure?.kind === 'unconfirmed' ? failure.error : undefined;
        const err = liveQuotaNativeId && unconfirmed && !(unconfirmed instanceof TurnDispatchUnconfirmedError)
          ? new TurnDispatchUnconfirmedError('The remote computer may have received this message.', { cause: unconfirmed })
          : unconfirmed ?? error;
        const latestSession = deps.getSession(sessionId);
        const canRebuildClosedSession =
          !recovery &&
          !closingRetry &&
          Boolean(createOpts) &&
          !userMessagePersisted &&
          !providerDispatchStarted &&
          !sendEvidence?.handedToTransport &&
          sendEvidence?.failure?.kind !== 'unconfirmed' &&
          !sendAccepted &&
          !requestedSendOpts.signal?.aborted &&
          isSessionUnavailableError(err) &&
          (!latestSession ||
            latestSession !== sess ||
            isClosingOrClosedSession(latestSession) ||
            latestSession.getStatus?.() === 'error');
        const hasValidNativeId = Boolean(sess.sdkSessionId && sess.sdkSessionId !== '<pending>' && sess.sdkSessionId !== '<failed>');
        const canRebuildUnavailableRemoteWithoutNative =
          !recovery &&
          !closingRetry &&
          Boolean(createOpts) &&
          Boolean(sess.agentDeviceId) &&
          !sess.remoteHostId &&
          !hasValidNativeId &&
          !sendAccepted &&
          !requestedSendOpts.signal?.aborted &&
          sendEvidence?.failure?.kind !== 'unconfirmed' &&
          isSubscriptionAccountUnavailableError(err) &&
          latestSession === sess &&
          !sess.isTurnRunning();
        const resumeRetryCurrent = () => !requestedSendOpts.signal?.aborted && !reconnectInput?.signal.aborted &&
          !reconnectInput?.schedulerRunSignal?.aborted && !reconnectInput?.wasStopped?.() &&
          reconnectInput?.isCurrent() !== false;
        if (resumeRefused && !recovery && !closingRetry && createOpts && !sendAccepted &&
          isProviderShareAgentDeviceId(sess.agentDeviceId) && !sess.remoteHostId && sess.agentKind !== 'acp' &&
          !sendEvidence?.handedToTransport && latestSession === sess && !sess.isTurnRunning() && resumeRetryCurrent()) {
          await deps.closeSessionIfCurrent(sessionId).catch(() => undefined);
          if (deps.getSession(sessionId) !== sess && resumeRetryCurrent()) {
            deps.log.info('send: shared resume refused before dispatch; recovering once', { sessionId });
            for (const clientId of userPromptPreviewClientIds) {
              deps.rollbackUserPromptPreview?.(userPromptPreviewSessionId!, clientId, 'maker_send:failed-before-dispatch');
            }
            if (directPreDispatchHookStarted) deps.onUndispatchedDirectUserTurn?.(sessionId);
            undoSchedulerRetryDispatch?.();
            cancelCardReply?.();
            cancelQuestionReply?.();
            undoSchedulerRetryDispatch = cancelCardReply = cancelQuestionReply = undefined;
            requestedSendOpts.onUndispatchedRetry?.();
            disposeReconnect();
            const inputClientIds = [
              ...(persistUserMessage ? [persistUserMessage.clientId] : []),
              ...persistedBatchRows,
            ];
            const rebuilt = await withUndispatchedInput(inputClientIds, () => rebuildClosingOrErrorSession(
              sessionId,
              createOpts,
              requestedSendOpts.signal,
              'shared-resume-retry',
              rewindPersistedUserMessageAfterClearIfStale,
              scheduledDispatch,
            ));
            if (rebuilt.kind === 'failure') return rebuilt.result;
            const retried = await dispatch(
              rebuilt.session,
              outgoingMessage,
              so,
              sessionId,
              createOpts,
              dispatchProductTurn,
              undefined,
              retryHandoff,
              true,
              userMessagePersisted,
            );
            if (retried.accepted && userMessagePersisted) cleanupAfterAcceptance?.();
            return retried;
          }
        }
        if (canRebuildClosedSession || canRebuildUnavailableRemoteWithoutNative) {
          deps.log.info(
            canRebuildUnavailableRemoteWithoutNative
              ? 'send: remote session without native id hit unavailable account; rebuilding once'
              : 'send: active session began closing before dispatch; rebuilding once',
            { sessionId },
          );
          if (userPromptPreviewSessionId && userPromptPreviewClientId) {
            for (const clientId of userPromptPreviewClientIds) deps.rollbackUserPromptPreview?.(
              userPromptPreviewSessionId,
              clientId,
              'maker_send:failed-before-dispatch',
            );
          }
          if (directPreDispatchHookStarted) {
            deps.onUndispatchedDirectUserTurn?.(sessionId);
          }
          if (canRebuildUnavailableRemoteWithoutNative) {
            requestedSendOpts.onUndispatchedRetry?.();
            await deps.closeSessionIfCurrent(sessionId).catch(() => undefined);
          }
          disposeReconnect();
          if (!canRebuildUnavailableRemoteWithoutNative || deps.getSession(sessionId) !== sess) {
            const rebuilt = await rebuildClosingOrErrorSession(
              sessionId,
              createOpts,
              requestedSendOpts.signal,
              'closing-retry',
              async () => {
                await rewindPersistedUserMessageAfterClearIfStale();
                await cleanupRejectedMaterialization();
              },
              scheduledDispatch,
            );
            if (rebuilt.kind === 'failure') return rebuilt.result;
            return dispatch(
              rebuilt.session,
              message,
              requestedSendOpts,
              sessionId,
              createOpts,
              dispatchProductTurn,
              undefined,
              retryHandoff,
              true,
              userMessagePersisted,
            );
          }
        }
        if (!sendAccepted) {
          await rewindPersistedUserMessageAfterClearIfStale();
          await cleanupRejectedMaterialization();
        }
        if (userPromptPreviewSessionId && userPromptPreviewClientId) {
          for (const clientId of userPromptPreviewClientIds) deps.rollbackUserPromptPreview?.(
            userPromptPreviewSessionId,
            clientId,
            'maker_send:failed-before-dispatch',
          );
        }
        if (directPreDispatchHookStarted) {
          deps.onUndispatchedDirectUserTurn?.(sessionId);
        }
        completion = { error: err };
        const quotaReopen = !!reopenQuotaNativeId && error instanceof RemoteAgentRemoteError
          && error.phase === 'start' && error.info.code === 'SUBSCRIPTION_ACCOUNT_LIMITED';
        const reopenRejection = sendEvidence?.reopenQuotaRejection;
        const canUseReopenOffer = quotaReopen && !sendEvidence?.handedToTransport
          && sendEvidence?.failure?.kind !== 'unconfirmed' && reopenRejection?.error === err;
        if (quotaReopen) {
          const reason = sendEvidence?.handedToTransport || unconfirmed ? 'send-written-or-unconfirmed'
            : !reconnect || !userMessagePersisted || sendAccepted ? 'ineligible'
              : reopenRejection?.error !== err ? 'not-captured'
                : !reopenRejection?.offer ? 'no-credential' : null;
          if (reason) deps.log.warn('send: shared quota reopen did not claim credential', { sessionId, reason });
        }
        if (reconnect && reconnectInput && sess.agentDeviceId && !sendAccepted && userMessagePersisted && persistUserMessage) {
          originalFailure = { error: err };
          const shareDeviceId = sess.agentDeviceId;
          const schedulerRunSignal = reconnectInput.schedulerRunSignal;
          const attempt = async () => {
            const rejection = sendEvidence?.liveQuotaRejection;
            const liveQuota = !!liveQuotaNativeId && rejection?.error === err;
            const cancelledBeforeDispatch = () => toCompatibleMakerSendResult(toDesktopSessionDispatchOutcome(
              { accepted: false, reason: 'cancelled-before-dispatch' },
              { source: 'maker-ipc', context: `SEND/${sessionId}/shared-reconnect` },
            ));
            const abandoned = reconnectInput.signal.aborted || schedulerRunSignal?.aborted ? 'input-cancelled'
              : requestedSendOpts.signal?.aborted ? 'stop'
                : !reconnectInput.isCurrent() ? 'new-input'
                  : !reconnect.isCurrent() ? 'share-unavailable' : null;
            if (abandoned) {
              deps.log.warn('send: remote agent switch credential abandoned', { sessionId, reason: abandoned });
              if (schedulerRunSignal?.aborted) return cancelledBeforeDispatch();
              reconnectInput.signal.throwIfAborted();
              throw err;
            }
            const assertCurrent = () => {
              requestedSendOpts.signal?.throwIfAborted();
              schedulerRunSignal?.throwIfAborted();
              if (!reconnectInput.isCurrent() || !reconnect.isCurrent()) throw err;
            };
            const reopenOffer = canUseReopenOffer ? reopenRejection?.offer : undefined;
            const offer = quotaReopen ? reopenOffer?.publish
              : sendEvidence?.handedToTransport || reconnectInput.liveQuotaOnly ? undefined : reconnect.takeOffer(err);
            if (!offer && !liveQuota) {
              if (!quotaReopen) deps.log.warn('send: remote agent switch credential abandoned', { sessionId, reason: 'no-credential' });
              throw err;
            }
            const guardReplacement = liveQuota || quotaReopen;
            const runId = so.origin?.kind === 'scheduler' ? so.origin.runId : undefined;
            let replacementSettled = false;
            let scheduledModesChanged = false;
            let replacementDispatching = false;
            let replacement: MakerSendTransactionSession | undefined;
            let stopped: true | undefined;
            let failure = err;
            if (!liveQuota) deps.onSharedReconnectClaimed?.(sessionId, persistUserMessage.clientId);
            try {
              const retry = async () => {
                requestedSendOpts.onUndispatchedRetry?.();
                assertCurrent();
                const signal = AbortSignal.any([reconnectInput.signal, reconnect.signal,
                  ...(schedulerRunSignal ? [schedulerRunSignal] : []),
                  ...(requestedSendOpts.signal ? [requestedSendOpts.signal] : []),
                ]);
                const closed = await reconnect.close({ signal, reopenQuota: !!reopenOffer }).catch((error: unknown) => {
                  deps.log.warn('send: remote agent switch credential abandoned', { sessionId, reason: 'close-failed' });
                  throw error;
                });
                if (closed) {
                  assertCurrent();
                  const replacementOpts = guardReplacement ? { ...so, signal }
                    : schedulerRunSignal ? { ...so, signal: so.signal ? AbortSignal.any([so.signal, schedulerRunSignal]) : schedulerRunSignal } : so;
                  if (guardReplacement) replacementEvidence.captureLiveQuota = 'replacement';
                  if (reopenOffer) replacementEvidence.onRequestWritten = reconnect.releaseBeforeWriteGuard;
                  const replacementResult = await dispatch(undefined, outgoingMessage, replacementOpts, sessionId, createOpts, dispatchProductTurn,
                    {
                      error: err, clientId: persistUserMessage.clientId, shareDeviceId,
                      signal,
                      runtimeContext, offer, assertCurrent,
                      commands: reconnect.commands,
                      ...(liveQuota ? { liveQuotaNativeId } : {}),
                      ...(reopenOffer ? { reopenQuotaNativeId, assertQuotaReopenOffer: reopenOffer.assertBeforeOpen } : {}),
                      ...(guardReplacement ? { undispatchedClientIds: persistedBatchRows } : {}),
                      onReplacementSession: session => {
                        replacement = session;
                        if (!guardReplacement) return;
                        const permission = session.stablePermissionModeState?.generation;
                        const plan = session.stablePlanModeState?.generation;
                        replacementEvidence.assertBeforeWrite = () => {
                          assertCurrent();
                          if (deps.getSession(sessionId) !== session || permission !== session.stablePermissionModeState?.generation
                            || plan !== session.stablePlanModeState?.generation) throw err;
                        };
                      },
                      onScheduledModesChanged: () => { scheduledModesChanged = true; },
                      onDispatching: () => { replacementDispatching = true; },
                      onDispatched: () => { replacementDispatched = true; },
                      ...(guardReplacement || reconnectInput.onUndispatchedFailure ? { observeSend: {
                        evidence: replacementEvidence,
                        run: send => reconnect.captureOffer(send, replacementEvidence, true),
                      } } : {}),
                      expectedClearBoundaryMs: persistUserMessage.expectedClearBoundaryMs,
                    });
                  const status = replacement?.getStatus?.();
                  const replacementLive = replacement != null && !replacement.hasStartedClosing?.()
                    && status !== 'closed' && status !== 'error';
                  const cancelledRun = runId && !replacementResult.accepted
                    && replacementResult.reason === 'cancelled-before-dispatch'
                    && (schedulerRunSignal?.aborted || reconnectInput.wasStopped?.());
                  if (guardReplacement && !replacementResult.accepted && !cancelledRun
                    && !replacementEvidence.handedToTransport) throw err;
                  if (replacementResult.accepted) {
                    replacementSettled = replacementLive && deps.getSession(sessionId) === replacement;
                    if (!replacementSettled) {
                      failure = new Error('Replacement session ended after dispatch without a terminal result');
                    }
                  } else if (replacementResult.reason === 'cancelled-before-dispatch' && reconnectInput.wasStopped?.()) {
                    stopped = true;
                  }
                  return replacementResult;
                }
                deps.log.warn('send: remote agent switch credential abandoned', { sessionId, reason: 'close-not-closed' });
                if (runId && (reconnectInput.wasStopped?.() || schedulerRunSignal?.aborted)) throw err;
                return undefined;
              };
              if (!liveQuota) return await retry();
              if (!rejection || !reconnectInput.retryLiveQuota) throw err;
              return await reconnectInput.retryLiveQuota(rejection, AbortSignal.any([reconnectInput.signal, reconnect.signal]), retry);
            } catch (error) {
              if (error instanceof TurnDispatchUnconfirmedError ||
                (guardReplacement && replacementEvidence.failure?.kind === 'unconfirmed')) {
                failure = error instanceof TurnDispatchUnconfirmedError ? error : new TurnDispatchUnconfirmedError(
                  'The remote computer may have received this message.', { cause: error },
                );
                throw failure;
              }
              if (runId && !replacementDispatching) {
                if (schedulerRunSignal?.aborted) return cancelledBeforeDispatch();
                if (reconnectInput.wasStopped?.()) {
                  stopped = true;
                  return cancelledBeforeDispatch();
                }
              }
              if (guardReplacement && !(runId && error instanceof SnapshotOperationDeadlineError)
                && (!replacementEvidence.handedToTransport || replacementEvidence.failure?.kind === 'not-written')) {
                if (reopenOffer && !reconnectInput.wasStopped?.()) reconnectInput.signal.throwIfAborted();
                throw err;
              }
              if (error instanceof SnapshotOperationDeadlineError) failure = error;
              reconnectInput.signal.throwIfAborted();
              throw error;
            } finally {
              if (runId && !schedulerRunSignal?.aborted && !replacementSettled && (stopped || !scheduledModesChanged)) {
                deps.onSharedReconnectFailed?.(sessionId, runId, failure, stopped);
              }
              if (!liveQuota) deps.onSharedReconnectFinished?.(sessionId, persistUserMessage.clientId);
            }
            return undefined;
          };
          const outcome = await attempt().then(
            result => ({ ok: true as const, result }),
            error => ({ ok: false as const, error }),
          );
          if (!outcome.ok) completion = { error: outcome.error };
          else if (outcome.result !== undefined) completion = { result: outcome.result };
          else if (deps.isSessionRunningError(err)) {
            throwIpcError('SESSION_RUNNING', `Session ${sessionId} is already running a turn`);
          }
        } else if (deps.isSessionRunningError(err)) {
          throwIpcError('SESSION_RUNNING', `Session ${sessionId} is already running a turn`);
        }
      } finally {
        try {
          if (!sendAccepted) {
            undoSchedulerRetryDispatch?.();
            try { cancelCardReply?.(); } finally { cancelQuestionReply?.(); }
          }
        } finally {
          disposeReconnect();
        }
      }

      if (reconnect && reconnectInput?.onUndispatchedFailure && sendEvidence && userMessagePersisted
        && !sendAccepted && !replacementDispatched && !('result' in completion && completion.result.accepted)
        && !reconnectInput.signal.aborted && !requestedSendOpts.signal?.aborted
        && !reconnectInput.schedulerRunSignal?.aborted && !reconnectInput.wasStopped?.() && reconnectInput.isCurrent()
        && [sendEvidence, replacementEvidence].every(evidence => !evidence.handedToTransport
          || evidence.failure?.kind === 'not-written' || evidence.failure?.kind === 'rejected')) {
        reconnectInput.onUndispatchedFailure();
        if (originalFailure) throw originalFailure.error;
        if (sendEvidence.failure) throw sendEvidence.failure.error;
        if ('result' in completion && !completion.result.accepted) throw new Error(completion.result.outcome.message);
      }
      if ('error' in completion) throw completion.error;
      return completion.result;
  }
}
