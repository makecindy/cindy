import { AsyncLocalStorage } from 'node:async_hooks';
import { ACP_ACTION_REQUIRED_REASON, type AcpActionRequiredDetails } from '@cindy/maker-shared/error-redaction';
import { cancelSessionUsageWait, editQueueText, finalizeQueueContent, hasQueuedCompactBarrier, nextSessionClearBoundary, toggleQueueLock, updateInteractionLock } from './sessionControlCore.js';
import { bindRemoteRunResume, type RemoteRunResumePin } from '../remote-agent/controller/readRecovery';
import { classifySteerFailure, isSteerDeliveryUncertainError, STEER_HANDOFF_PHASE, steerRejectionMessage, type SteerHandoffPhaseTracker } from './steerDeliveryCore.js';
import { isOrcaPeerCollabEnabled } from './orcaPeerCollabMode.js';
import {
  classifyDeliveredTurnInput,
  classifyDeliveredTurnInputSource,
  rebuildQueuedOrcaPeerMessage,
  validatePeerQueueMerge,
  type ActiveTurnDeliveredSnapshot,
  type DeliveredTurnInput,
  type PeerQueueMergeRejectReason,
} from './orcaTurnAttribution.js';
import { compactDispatchReceipt, compactDispatchException, isSessionRunningError } from './compactDispatchReceiptCore.js';
import type { UserReplayTarget } from './agentHandoff.js';
import type { SharedLiveQuotaRejection } from '../remote-agent/controller/proxyHandle.js';
import { handOffSendToSessionLock } from './sendToSessionLock.js';
import type { CapturedLiveQuotaRecovery } from './makerSendTransaction.js';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare.js';
import { isStructuredUserContentObject } from '../../shared/messageContentShape.js';
import type { ClaimedOversizedInput } from './contextOverflowRollover.js';
import {
  ACCEPTED_ATTACHMENT_REPLAY, applyPersistedAttachments, persistedAttachmentError,
  preservePersistedAttachmentOrigins, type OnInputPersisted,
} from './attachmentReplay.js';
import { parseOutputLimitDetails, type OutputLimitDetails } from '@cindy/maker-shared';
import { dispatchReplyTargetOf } from './dispatchReceipt.js';
import { FORWARDED_REQUEST_RECEIPT, type ForwardedRequestSource, verifiedOwnerRequestText } from '../../shared/forwardedRequest.js';
import { TELEGRAM_QUESTION_ORIGIN, telegramQuestionAnswerOrigin, inheritTelegramQuestionRetry } from './telegramQuestionReply.js';
import { HOST_WAKE_ROUTE, hostWakeRouteOf, inheritHostWakeRetry, stampHostWakeInput, type HostWakeRoute } from './channelTurnSignal.js';
import type { AgentEvent, Session } from '@cindy/maker-core';
import {
  ACP_IMAGE_PROMPT_TOO_LARGE,
  isRemoteCompactEncryptedContentError,
  TurnDispatchRejectedError,
  UPSTREAM_OVERLOAD_REASON,
} from '@cindy/maker-core';
import { ASYNC_QUESTION_ANSWER, SUPERSEDE_ASYNC_QUESTIONS, AUTO_REVIEW_SOURCE_CONTENT, AUTO_REVIEW_USER_INTENT, REPORT_UNKNOWN_TURN_OUTCOME } from '@cindy/maker-core';
import { getDeviceLinkInvokeContext } from '../device-link/invoke-context.js';
import { assertSharedTaskQueueMutation } from './sharedTaskInput.js';
import { isKnownOrcaWorkerSession } from './orcaManualInterrupt.js';
import {
  acceptTaskActionRecoveryCopy,
  applyGhostMessageRewrite,
  assertTaskActionCurrent,
  bindTaskActionInput,
  combineInputGuards,
  hasTaskActionAuthorization,
  LOCAL_TASK_ACTION_INPUT_AUTH,
  readPersistedLocalTaskActionAuth,
  restoreLocalTaskActionAuth,
  taskActionRevocationCode,
  taskActionInputGuard,
  TASK_ACTION_INPUT_GUARD,
  type PersistedLocalTaskActionAuth,
  type TaskActionDeliveryGuard,
} from './taskActionAuthorization.js';
import { isBotGroupClientId } from '../../shared/botGroupChat.js';
import { readPeerSource } from '@cindy/maker-shared/message-source';
import { BOT_SUBSCRIPTION_STARTUP_ADMISSION_REASON, REMOTE_STARTUP_RESTART_RECOVERY_REASON, isRemoteLocationUnavailableError, isStartupTakeoverReason } from './botCandidateRecovery.js';
import { isUndeliveredSend } from '../remote-agent/undeliveredSend.js';
import { deriveSafetyRefusalRetryIds } from '../model-groups/switchApplyCore.js';
import {
  attachStartupRecoveryRemainingMs,
  clearStartupRecoveryRemainingMs,
  isRemoteStartupRestartRecoverableError,
} from '../../shared/sharedTaskRecovery.js';
import {
  REMOTE_STARTUP_WINDOW_MS,
  remoteStartupRestartBackoffMs,
  remoteStartupRestartMaxAttempts,
} from './remoteStartupRestartRecovery.js';
import { BotRouteWaitingForIdleError } from './modelSelectionBusyError.js';
import { BotCapabilityRefreshDeferredError } from './botCompactRuntimeRefresh.js';
import { RemoteAccountReadUnavailable } from '../subscription-accounts/remotePreflight.js';
import { SchedulerQueuedPreparationError, taskMoveBlockFromRejection } from './schedulerQueuedPreparation.js';
import { SnapshotOperationDeadlineError } from '../utils/operationBudget.js';
import { decideProviderGroupFailure, ProviderGroupMemberBlockedError, ProviderGroupUsageLimitError } from '../provider-group/failurePolicy.js';
import { MCP_APP_MESSAGE_GUARD, isUnrestorableMcpAppMessage, queuedAppMessageGuard, type McpAppMessageGuard } from '../mcp-apps/message.js';
import { isOwnerOwnMessage } from '../input-handoff/ownerMessage.js';
import { isIpcError } from '../../shared/ipc-errors.js';
import { sanitizeSourceMessageClientId } from '@cindy/maker-shared/message-source';
import { isHiddenPendingQueueClientId, visibleSessionQueueBlock, QUEUE_MOVE_ANCHOR_STALE, type QueueMoveAnchor } from '@cindy/maker-shared/queue';
import { throwIpcError } from '../utils/ipcValidate.js';
import { WORKTREE_PROVISIONING_LOCK_ID } from '../../shared/worktreeProvisioning.js';

import {
  ACP_BYOK_MODEL_RELAY_REVOKED_REASON,
  ACP_BYOK_PLUGIN_BINDING_REMOVED_REASON,
  ACP_POLICY_REFUSAL_REASON,
  TURN_OUTCOME_UNKNOWN_REASON,
  PROVIDER_SAFETY_REFUSAL_REASON,
  isProviderSafetyRefusalError,
  isSafetyRefusalStopReason,
  parseAgentErrorCode,
  redactSensitiveText,
  requiresAgentErrorConfigurationChange,
} from '@cindy/maker-shared/error-redaction';
import { isUnsupportedResponsesImageErrorPayload } from '@cindy/responses-chat-bridge';
import {
  isClaudeInvalidImageError,
  isImageInputUnsupportedError,
  isInvalidEncryptedContentError,
} from '../../shared/inputError.js';
import { isCodexSharedAuthLinkUnavailableError } from '../../shared/codexAuthReason.js';
import { readStructuredUsageResetAt } from '../goal-host/usageLimit.js';
import { isAccountUsageLimitError } from './usageLimitAutoResume.js';
import { parseGeminiInputRateLimit } from '@cindy/maker-shared/error-redaction';
import type { UsageLimitRecoverySnapshot } from './usageLimitRecoveryStore.js';
import { classifyChildTaskTerminalFailure, type ChildTaskTerminalFailureKind } from './childTaskFailureReceiptCore.js';
import {
  classifyNetworkRecoveryReason,
  type NetworkRecoveryErrorSignals,
} from './networkRecoveryAutoResume.js';
import type { NetworkRecoverySnapshot } from './networkRecoveryStore.js';
import { createLogger } from '../logger.js';
import {
  observeSendDiagnostic, recordSendDiagnostic, remoteSendFailureOf, sendDiagnosticRef, withRemoteSendDiagnosticScope, type RemoteSendFailure,
} from '../remote-agent/sendDiagnostics.js';
import { QUEUED_MESSAGE_PROJECTION, type QueuedMessageProjection } from './queuedMessageProjection.js';
import { mergeManualQueueContent } from './manualQueueMergeCore.js';
import { QUEUED_TURN_BATCH, QUEUED_TURN_BATCH_ATTEMPT, type QueuedTurnBatchAttempt, QUEUE_BATCH_MAX_ITEMS, QUEUE_BATCH_MAX_CHARS, combineQueuedTurnMessages, queuedTurnBatchSource, sameQueueBatchDispatchOptions, queueBatchTextLength, queuedBatchDeliveryUncertain } from './queuedTurnBatch.js';
import {
  AUTO_REVIEW_COMPOSER_QUOTES,
  AUTO_REVIEW_DELEGATED_CONTINUATION,
  AUTO_REVIEW_INTERRUPTED_CONTINUATION,
  extractAutoReviewComposerQuotes,
  isAttachmentOnlyContent,
  isSessionAgentRequestReceipt,
  isUntrustedInputSource,
  readAutoReviewUserText,
} from './autoReviewUserIntent.js';
import type { AutoReviewQuotedMessage } from '@cindy/maker-shared/auto-review-intent';
import type { createMessage as createDbMessage } from '../localDb/ipc/messages.js';
import { REPLY_QUOTE_SOURCE_CONTENT } from './chatReplyQuoteNote.js';
import type { touchUserSendInDb } from '../localDb/ipc/sessions.js';
import { isQueueEditConfirmation, sameEditDocument, type QueueEditConfirmation, type QueueEditHandle, type QueueEditHolder } from './queueEditConfirmation.js';
import type { AgentInputQueueSnapshotItem, AgentInputQueueSnapshotState } from '../localDb/agentInputQueueSnapshots.js';
import { isDbTransportFailure } from '../localDb/client/DbTransport.js';
import { recordUnsentInputDiagnostic } from '../localDb/unsentInputDiagnostics.js';
import type { UnsentInput, UnsentInputMutation } from '@cindy/device-link';
import { HOST_STARTUP_ERROR_REASON, LOCAL_ACP_STARTUP_RETRY_GENERATION } from '../maker-host/send-outcome.js';
import {
  isLocalCodexSource, runCodexAccountReadRetry, codexAccountReadRetryIdentities,
  type CodexAccountReadRetry, type CodexAccountSource,
} from '../subscription-accounts/accountServiceError.js';
import { readCodexSourceDepartureClock, sessionRuntimeGenerationMatches, trackCodexSourceDeparture } from './sessionRuntimeControl.js';
import type { QueuedAttachmentReceipt } from './queuedAttachmentOwnership.js';
import {
  ACP_TRANSIENT_EXECUTOR_STEP_AUTO_RESUME_REASON,
  ACP_TRANSIENT_MODEL_CATALOG_AUTO_RESUME_REASON,
  acpTransientRebuildMaxAttemptsForReason,
  autoResumeReasonForSignals,
  codexReconnectRecoveryNote,
  isAcpUnreadableMediaError,
  isContinuationOnlyAutoResumeReason,
  isInterruptedTurnError,
  isUnexpectedWorkerStreamEnd,
  type InterruptedTurnErrorSignals,
} from './interruptedTurnAutoResume.js';
import { retainRecoveryStop } from './terminalTurnErrorSignals.js';
import type { SuppressedTurnErrorOwner } from './autoResumeBookkeeping.js';
import {
  accountReplayTarget,
  canRecoverDirectSessionOrigin,
  isAutomaticInputReplay,
  isIndependentSchedulerOrigin,
  isKeyedScriptDelivery,
  QUEUED_EXECUTION_SOURCE,
  type QueuedExecutionSource,
  queuedDeviceInputOrigin,
  queuedExecutionSource,
  replayIdentity,
  restoreTrustedDesktopQueuedOrigin,
  revokeTrustedDesktopQueuedOrigin,
  TRUSTED_DESKTOP_PI_COMMAND_SNAPSHOT,
  visibleReplayClientId,
} from './queuedInputOrigin.js';
import { DEVICE_INPUT_ORIGIN, isDeviceInputSource, type DeviceInputOrigin } from './mobileClientPromptNote.js';
import type {
  DesktopSessionDispatchFailure,
  HostSendFailureCode,
  HostSendOutcome,
} from '../maker-host/send-outcome.js';
import type {
  AgentInputCreateOpts,
  AgentInputDelivery,
  AgentInputMakerMessage,
  AgentInputNetworkRecoveryReason,
  AgentInputProjection,
  AgentInputQueuedMessage,
  AgentInputRecovery,
  AgentInputSessionReferenceContext,
  AgentInputToolLoopDetails,
  AutoResumeAgentSwitchCause,
  AutoResumeInfo,
  ReconnectHandoff,
  RecoveryCheckpoint,
} from '../../shared/agentInputQueue.js';
import {
  FEISHU_CARD_REPLY,
  HOST_ONLY_AGENT_PREFIX,
  NETWORK_RECOVERY_AUTO_RESUME_REASON,
  appendNoteToMakerUserMessage,
  orcaDuplicateNotice,
  buildMakerUserMessage,
  getAgentInputAttachmentBlockType,
  getAgentFacingText,
  isAutomaticInputOriginKind,
  isOrcaPeerDeliveryItem,
  isUncertainIsolatedQueueItem,
  isUncertainPeerDeliveryItem,
  isUncertainPeerSteerItem,
  normalizeAgentInputClearBoundaryMs,
  resolveOrcaPeerHostNoticeClientId,
  stripUncertainPeerSteerState,
  parseAgentInputToolLoopDetails,
  projectionRetryText,
  isPriorHeldInput,
  queueRowAtFront,
  sanitizeQueuedMessageForPersistence,
  updateQueuedMessageContent,
  updateQueuedMessageText,
  USAGE_LIMIT_RESET_AUTO_RESUME_REASON,
} from '../../shared/agentInputQueue.js';
import { CONTINUE_AFTER_APP_EXIT_PROMPT, CONTINUE_AFTER_ERROR_PROMPT, syntheticTriggerKind } from '../../shared/interruptedTurn.js';
import {
  CONTINUE_AFTER_REMOTE_RUN_ENDED_PROMPT,
  INTERRUPTED_TOOL_RESULT_GUIDANCE,
  REMOTE_RUN_ENDED_REASON,
  canContinueFailedTurn,
  isRemoteExecBackgroundWakeupClientId,
  isRemoteRunEndedContinuationPrompt,
  isSyntheticTriggerText,
} from '@cindy/maker-shared/synthetic-trigger';
import { attachSessionReferenceMetadata } from '../../shared/sessionReferenceMetadata.js';
import type {
  AgentInputTailRecovery,
  AgentSendToSessionHint,
  AgentSessionReadHint,
} from '@cindy/maker-shared/agent-input-projection';
import { collectInlineMessageReferenceKeys } from '@cindy/maker-shared/agent-input-projection';
import {
  appendRecoveryCheckpointPrompt,
  buildRecoveryCheckpoint,
  RECOVERY_CHECKPOINT_MARKER,
  type RecoveryContextSnapshot,
} from './recoveryCoordinator.js';
import {
  isUnrestorableLegacyBotQueueClientId,
  projectSessionQueueForInspection,
  type SessionQueueInspectionEntry,
} from './sessionQueueInspection.js';

const log = createLogger('maker-input-coordinator');
export const SESSION_REWIND_INPUT_LOCK_ID = 'session-rewind';
const SESSION_RUNNING_RETRY_DELAY_MS = 250;
const UNOBSERVED_TERMINAL_GRACE_MS = 3_000;
const QUEUED_TURN_CHECK_DELAY_MS = 2_000;
const AUTO_RESUME_SESSION_RUNNING_RETRY_DELAY_MS = 10_000;
const MAX_AUTO_RESUME_DISPATCH_ATTEMPTS = 3;
const CREDENTIAL_SWITCH_RETRY_DELAY_MS = 10_000;
const BOT_CAPABILITY_REFRESH_RETRY_DELAY_MS = 2_000;
const DATABASE_RETRY_DELAYS_MS = [5_000, 15_000, 30_000, 60_000] as const;
const DATABASE_RETRY_QUIET_ATTEMPTS = 3;
const TERMINAL_DONE_FALLBACK_DELAY_MS = 250;
const REWIND_BOUNDARY_POLL_INTERVAL_MS = 100;
const RESTORED_INPUT_AUTO_RESUME_MAX_AGE_MS = 60 * 60_000;

type QueuedAttachment = NonNullable<AgentInputQueuedMessage['files']>[number];

function queuedAutoReviewText(item: AgentInputQueuedMessage): string {
  return typeof item.autoReviewUserText === 'string' ? item.autoReviewUserText
    : verifiedOwnerRequestText(item.autoReviewUserText) ?? '';
}

function hasVerifiedAutoReviewInput(item: AgentInputQueuedMessage): boolean {
  return !isUntrustedInputSource(item)
    && typeof item.autoReviewUserText === 'string'
    && (item.autoReviewUserText.trim().length > 0 || isAttachmentOnlyContent(item.persistedContent));
}

function isMakerImageAttachment(file: Pick<QueuedAttachment, 'category' | 'ext'>): boolean {
  return getAgentInputAttachmentBlockType(file.category, file.ext) === 'image';
}

function attachmentSourceKey(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.url === 'string') return `url:${record.url}`;
  if (typeof record.base64 === 'string') return `base64:${record.base64}`;
  return null;
}

function stripQueuedMessageImages(item: AgentInputQueuedMessage): AgentInputQueuedMessage {
  const remainingFiles = item.files?.filter((file) => !isMakerImageAttachment(file));
  const remainingContextFiles = item.contextFiles?.filter((file) => !isMakerImageAttachment(file));
  const remainingImageSources = new Set(
    (remainingFiles ?? [])
      .filter((file) => file.category === 'image')
      .map(attachmentSourceKey)
      .filter((source): source is string => source !== null),
  );
  const chatMessage = { ...item.chatMessage };
  const remainingChatImages = chatMessage.images?.filter((image) => {
    const source = attachmentSourceKey(image);
    return source !== null && remainingImageSources.has(source);
  });
  if (remainingChatImages && remainingChatImages.length > 0) {
    chatMessage.images = remainingChatImages;
  } else {
    delete chatMessage.images;
  }

  const compatibleChatMessage = chatMessage as typeof chatMessage & {
    retryFiles?: QueuedAttachment[];
  };
  if (Array.isArray(compatibleChatMessage.retryFiles)) {
    const retryFiles = compatibleChatMessage.retryFiles.filter(
      (file) => !isMakerImageAttachment(file),
    );
    if (retryFiles.length > 0) compatibleChatMessage.retryFiles = retryFiles;
    else delete compatibleChatMessage.retryFiles;
  }

  let persistedContent = item.persistedContent;
  try {
    const parsed = JSON.parse(persistedContent) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      const remainingPersistedImages = Array.isArray(record.images)
        ? record.images.filter((image) => {
            const source = attachmentSourceKey(image);
            return source !== null && remainingImageSources.has(source);
          })
        : [];
      persistedContent = JSON.stringify({
        ...record,
        images: remainingPersistedImages,
      });
    }
  } catch {
  }

  const stripped: AgentInputQueuedMessage = {
    ...item,
    persistedContent,
    chatMessage,
  };
  if (remainingFiles && remainingFiles.length > 0) stripped.files = remainingFiles;
  else delete stripped.files;
  if (remainingContextFiles && remainingContextFiles.length > 0) stripped.contextFiles = remainingContextFiles;
  else delete stripped.contextFiles;
  return stripped;
}

function stripQueuedMessageAttachments(item: AgentInputQueuedMessage): AgentInputQueuedMessage {
  const chatMessage = { ...item.chatMessage };
  delete chatMessage.images;
  delete chatMessage.files;
  const compatibleChatMessage = chatMessage as typeof chatMessage & {
    retryFiles?: QueuedAttachment[];
  };
  delete compatibleChatMessage.retryFiles;
  let persistedContent = item.persistedContent;
  try {
    const parsed = JSON.parse(persistedContent) as unknown;
    if (isStructuredUserContentObject(parsed)) {
      const { images: _images, files: _files, ...rest } = parsed;
      persistedContent = JSON.stringify({ ...rest, images: [], files: [] });
    }
  } catch {
  }
  const stripped: AgentInputQueuedMessage = {
    ...item,
    persistedContent,
    chatMessage,
  };
  delete stripped.files;
  delete stripped.contextFiles;
  return stripped;
}

function hasRetryableQueuedContent(item: AgentInputQueuedMessage): boolean {
  return (
    getAgentFacingText(item).trim().length > 0 ||
    (item.files?.length ?? 0) > 0 ||
    (item.contextFiles?.length ?? 0) > 0 ||
    (item.mentions?.length ?? 0) > 0 ||
    (item.sessionRefs?.length ?? 0) > 0
  );
}

export interface AgentInputSendOpts {
  readonly [STEER_HANDOFF_PHASE]?: SteerHandoffPhaseTracker;
  [LOCAL_ACP_STARTUP_RETRY_GENERATION]?: number;
  readonly [QUEUED_MESSAGE_PROJECTION]?: QueuedMessageProjection;
  [ACCEPTED_ATTACHMENT_REPLAY]?: true;
  readonly [TELEGRAM_QUESTION_ORIGIN]?: import('@cindy/maker-core').SendOrigin;
  readonly [HOST_WAKE_ROUTE]?: HostWakeRoute;
  onUndispatchedRetry?: () => void;
  skipArchivedRestore?: boolean;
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
    wasStopped(): boolean;
  };
  readonly [ASYNC_QUESTION_ANSWER]?: true;
  readonly [SUPERSEDE_ASYNC_QUESTIONS]?: true;
  beforeProviderStart?: () => Promise<void>;
  feishuGuestScope?: AgentInputQueuedMessage['feishuGuestScope'];
  peerInbox?: AgentInputQueuedMessage['peerInbox'];
  channelGuestInput?: AgentInputQueuedMessage['channelGuestInput'];
  [FEISHU_CARD_REPLY]?: AgentInputQueuedMessage['feishuCardReply'];
  directSessionRecovery?: AgentInputQueuedMessage['directSessionRecovery'];
  readonly [MCP_APP_MESSAGE_GUARD]?: McpAppMessageGuard;
  readonly [AUTO_REVIEW_DELEGATED_CONTINUATION]?: true;
  readonly [AUTO_REVIEW_INTERRUPTED_CONTINUATION]?: true;
  retryUserClientId?: string;
  userInitiatedRecovery?: boolean;
  deviceLinkRecovery?: true;
  cleanSafetyRebuild?: true | { retryClientId?: string; refusedTurnClientId?: string };
  toolsDisabled?: boolean;
  readonly [AUTO_REVIEW_SOURCE_CONTENT]?: string;
  readonly [AUTO_REVIEW_USER_INTENT]?: string;
  readonly [REPORT_UNKNOWN_TURN_OUTCOME]?: true;
  readonly [AUTO_REVIEW_COMPOSER_QUOTES]?: readonly AutoReviewQuotedMessage[];
  readonly [REPLY_QUOTE_SOURCE_CONTENT]?: string;
  messageUuid?: string;
  userName?: string;
  throwOnStartFailure?: boolean;
  signal?: AbortSignal;
  turnAttemptToken?: number;
  origin?: { kind: 'scheduler'; scheduleId: string; scheduleName: string; runId?: string };
  fromMobileClient?: boolean;
  [DEVICE_INPUT_ORIGIN]?: DeviceInputOrigin;
  uiLanguage?: string;
  classicalStyle?: string;
  fromDeviceLinkClient?: boolean;
  sourceDevice?: AgentInputQueuedMessage['sourceDevice'];
  voiceDictation?: true;
  onVoiceDictationNoteApplied?: () => void;
  sourceOrigin?: AgentInputQueuedMessage['origin'];
  readonly [QUEUED_EXECUTION_SOURCE]?: QueuedExecutionSource;
  [FORWARDED_REQUEST_RECEIPT]?: AgentInputQueuedMessage['autoReviewUserText'];
  sourcePlugin?: AgentInputQueuedMessage['sourcePlugin'];
  sharedTaskAuthor?: AgentInputQueuedMessage['sharedTaskAuthor'];
  expectedClearBoundaryMs?: number | null;
  expectedInputGeneration?: number;
  expectedTurnSession?: object;
  expectedTurnGeneration?: number;
  onSchedulerRetryDispatching?: (turn: { sessionInstanceId: string; turnGeneration: number }) => (() => void) | undefined;
  onVendorTurnReserved?: (generation: number) => void;
  [QUEUED_TURN_BATCH]?: NonNullable<AgentInputSendOpts['persistUserMessage']>[];
  [QUEUED_TURN_BATCH_ATTEMPT]?: QueuedTurnBatchAttempt;
  persistUserMessage?: {
    [AUTO_REVIEW_SOURCE_CONTENT]?: string;
    [FORWARDED_REQUEST_RECEIPT]?: AgentInputQueuedMessage['autoReviewUserText'];
    botTaskCoordination?: AgentInputQueuedMessage['botTaskCoordination'];
    sharedTaskAuthor?: AgentInputQueuedMessage['sharedTaskAuthor'];
    silentInput?: true;
    sourcePlugin?: AgentInputQueuedMessage['sourcePlugin'];
    voiceDictation?: true;
    clientId: string;
    content: string;
    agentFacingWireContent?: unknown;
    sdkSessionId?: string;
    delivery: AgentInputDelivery;
    expectedClearBoundaryMs?: number | null;
    expectedInputGeneration?: number;
    autoResume?: boolean;
    automaticReplaySourceClientId?: string;
    handoffRetryClientId?: string;
    autoResumeInfo?: AutoResumeInfo;
    recoveryCheckpoint?: RecoveryCheckpoint;
    origin?: AgentInputQueuedMessage['origin'];
    shouldBroadcast?: () => boolean;
    onPersisting?: () => void;
    onPersisted?: OnInputPersisted;
    onPersistFailed?: () => void;
  };
}

export type AutoRetryOutcome = 'resumed' | 'superseded' | 'no-progress';

export type AgentInputHostSendFailureCode = HostSendFailureCode;

export type AgentInputSendResult =
  | HostSendOutcome
  | { kind: 'session-dispatch'; source: string; dispatched: true }
  | {
      kind: 'session-dispatch';
      source: string;
      dispatched: false;
      reason: DesktopSessionDispatchFailure['reason'];
      message: string;
      context: string;
    };

export type UndispatchedInputFailureLocation = 'queue-head' | 'active-turn';

export interface AgentInputCoordinatorDeps {
  now?: () => number;
  sendToSessionHint?: (sessionId: string, receiver: 'live' | 'send') => AgentSendToSessionHint | undefined | Promise<AgentSendToSessionHint | undefined>;
  sessionReadHint?: (sessionId: string, receiver: 'live' | 'send') => AgentSessionReadHint | undefined;
  assertNewInputAccepted?: () => void;
  remoteAutoBridgeWake?: {
    shouldDefer(sessionId: string, item: AgentInputQueuedMessage): boolean;
    subscribeAwake(listener: () => void): () => void;
  };
  mayStartQueuedDispatch?: (sessionId: string) => boolean;
  assertQueuedOrcaAuthority?(sessionId: string, item: AgentInputQueuedMessage): Promise<void>;
  canRestoreOrcaReport?: (sessionId: string, item: AgentInputQueuedMessage) => Promise<boolean>;
  awaitQueuePersistence?: (sessionId: string) => Promise<void>;
  sendToAgent: (
    sessionId: string,
    message: AgentInputMakerMessage,
    createOpts: AgentInputCreateOpts,
    sendOpts: AgentInputSendOpts,
  ) => Promise<AgentInputSendResult>;
  steerToAgent: (
    sessionId: string,
    message: AgentInputMakerMessage,
    sendOpts: AgentInputSendOpts,
  ) => Promise<void>;
  abortSession: (sessionId: string) => Promise<void>;
  isTurnRunning: (sessionId: string) => boolean;
  supportsSameTurnSteer?: (sessionId: string) => boolean | null | undefined;
  isAwaitingBackgroundTasks?: (sessionId: string) => boolean;
  hasPendingAgentSwitch?: (sessionId: string) => boolean;
  isLiveTurnRunning?: (sessionId: string) => boolean | undefined;
  isLiveSessionPresent?: (sessionId: string) => boolean | undefined;
  getTurnGeneration?: (sessionId: string) => number | null;
  getObservedCurrentTurnTerminal?: (
    sessionId: string,
  ) => {
    kind: 'none' | 'done' | 'error';
    generation?: number;
    message?: string;
    reason?: string;
    sdkError?: string;
    errorStatus?: number;
    toolLoop?: AgentInputToolLoopDetails;
    outputLimit?: OutputLimitDetails;
    actionRequired?: AcpActionRequiredDetails;
  } | undefined;
  getTurnSessionIdentity?: (sessionId: string) => object | null;
  closeSessionForRebuild: (sessionId: string) => Promise<void>;
  retryCodexSharedAuthLink?: () => Promise<void>;
  reconcileTurnIdle?: (sessionId: string) => boolean;
  onStoppedTurnRelease?: (sessionId: string) => void;
  hasPendingInteraction: (sessionId: string) => boolean;
  getAgentKind: (sessionId: string) => AgentInputCreateOpts['agentKind'] | null;
  getSdkSessionId: (sessionId: string) => Promise<string | undefined>;
  getRecoveryContextSnapshot?: (
    sessionId: string,
    userClientId: string,
  ) => Promise<RecoveryContextSnapshot>;
  createUserMessage: (
    sessionId: Parameters<typeof createDbMessage>[0],
    message: Parameters<typeof createDbMessage>[1],
    opts?: Parameters<typeof createDbMessage>[2] & { skipTurnLifecycle?: true },
  ) => ReturnType<typeof createDbMessage>;
  touchUserSend: typeof touchUserSendInDb;
  rewindPersistedUserMessageAfterClear?: (
    sessionId: string,
    clientId: string,
    options?: { discard?: boolean; keepSessionMediaRefs?: boolean; onlySteerUuid?: string },
  ) => Promise<void>;
  hasAssistantProgressAfter?: (sessionId: string, userClientId: string) => Promise<boolean>;
  supersedeRetriedUserTurn?: (
    sessionId: string,
    args: { supersededUserClientId: string; retryUserClientId: string },
  ) => Promise<unknown>;
  getLastAssistantTranscriptUuid?: (sessionId: string) => string | undefined;
  onResumableTurnError?: (
    sessionId: string,
    signals: InterruptedTurnErrorSignals,
    item: AgentInputQueuedMessage,
  ) => AutoResumeInfo | null;
  onUsageLimitedTurnError?: (
    sessionId: string,
    signals: InterruptedTurnErrorSignals,
    item: AgentInputQueuedMessage,
    candidateToken: number,
    providerGroupOnly?: true,
  ) => void;
  shouldHoldTurnForSleep?: (sessionId: string, item: AgentInputQueuedMessage, signals: NetworkRecoveryErrorSignals) => boolean;
  onNetworkRecoverableError?: (
    sessionId: string,
    signals: NetworkRecoveryErrorSignals,
    item: AgentInputQueuedMessage,
    candidateToken: number,
    sleepHeld?: boolean,
  ) => void;
  isScheduledQuotaInput?: (item: AgentInputQueuedMessage) => boolean;
  isSmartRoutedTurn?: (sessionId: string, item: AgentInputQueuedMessage) => boolean;
  providerGroupSwitchCandidate?: (
    sessionId: string,
    signals: InterruptedTurnErrorSignals,
    item: AgentInputQueuedMessage,
  ) => AutoResumeAgentSwitchCause | null;
  claimExternalAutomaticRecovery?: (sessionId: string) => boolean;
  onScheduledStartupRejected?: (sessionId: string, item: AgentInputQueuedMessage, message: string) => void;
  scheduledModelFallbackAllowed?: (sessionId: string, item: AgentInputQueuedMessage) => boolean;
  isResumableTurnErrorCandidate?: (
    signals: InterruptedTurnErrorSignals,
    item?: AgentInputQueuedMessage | null,
  ) => boolean;
  onResumableTurnErrorDiscarded?: (
    sessionId: string,
    options: {
      surfaceError: boolean;
      owner: SuppressedTurnErrorOwner;
      reconnectHandoff?: ReconnectHandoff;
      providerGroupSwitchHoldId?: number;
    },
  ) => void;
  resolveSessionReferences?: (
    refs: AgentInputQueuedMessage['sessionRefs'],
    options?: { inlineMessageKeys?: ReadonlySet<string> },
  ) => Promise<AgentInputSessionReferenceContext[]>;
  refreshAgentReferencesBeforeDispatch?: (
    item: AgentInputQueuedMessage,
  ) => Promise<void>;
  assertQueuedInputAdmissible?: (item: AgentInputQueuedMessage) => void;
  emitProjection: (projection: AgentInputProjection) => void;
  screenUserMessage?: (
    sessionId: string,
    agentFacingText: string,
    item: AgentInputQueuedMessage,
  ) => Promise<
    | { action: 'allow' }
    | { action: 'block'; ghostId: string; ghostName: string; reason: string }
    | { action: 'rewrite'; ghostId: string; ghostName: string; text: string }
  >;
  onUserMessageBlocked?: (
    sessionId: string,
    item: AgentInputQueuedMessage,
    verdict: { ghostId: string; ghostName: string; reason: string },
  ) => void;
  onUserMessageRewritten?: (
    sessionId: string,
    item: AgentInputQueuedMessage,
    info: { ghostId: string; ghostName: string; text: string; originalText: string },
  ) => void;
  beforeDispatchUserTurn?: (
    sessionId: string,
    item: AgentInputQueuedMessage,
    signal?: AbortSignal,
  ) => void | Promise<void>;
  remoteStartupRecovery?: {
    resolvePeer?(sessionId: string, agentDeviceId: string | null | undefined): string | null;
    isPeerRestarting?(agentDeviceId: string): boolean;
    onPeerRecovered?(agentDeviceId: string, wake: () => void): () => void;
    getOwnerScope?(): string | null;
    isEligible(sessionId: string, signal: AbortSignal): Promise<boolean>;
    now?(): number;
    delayMs?(attempt: number): number;
    setTimer?(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
    clearTimer?(timer: ReturnType<typeof setTimeout>): void;
  };
  onRetryUndispatchedUserTurn?: (sessionId: string, item: AgentInputQueuedMessage) => void;
  onUndispatchedUserTurn?: (
    sessionId: string,
    item: AgentInputQueuedMessage,
    disposition: 'cancelled' | 'failed',
    error?: string,
  ) => void;
  onRecordedDispatchRejected?: (item: AgentInputQueuedMessage) => void;
  onUserMessagePersisting?: (sessionId: string, item: AgentInputQueuedMessage) => void;
  onUserMessagePersisted?: (sessionId: string, item: AgentInputQueuedMessage) => void;
  onUserMessageQueryable?: (sessionId: string, item: AgentInputQueuedMessage) => void;
  onUserMessagePersistenceFailed?: (
    sessionId: string,
    item: AgentInputQueuedMessage,
    opts: { retainForRetry: boolean },
  ) => void;
  onRejectedUserTurn?: (sessionId: string, item: AgentInputQueuedMessage) => void;
  onUndispatchedInputFailure?: (
    sessionId: string,
    item: AgentInputQueuedMessage,
    error: string,
    location: UndispatchedInputFailureLocation,
  ) => void;
  persistTerminalSendError?: (sessionId: string, message: string, attemptToken?: number, actionRequired?: AcpActionRequiredDetails, reason?: string) =>
    string | { persistId: string; errorInstanceId: string } | void;
  onPersistedSendRejected?: (
    sessionId: string, message: string, item?: AgentInputQueuedMessage, recovering?: boolean,
  ) => void;
  onUnconfirmedAutoResumeTurn?: (sessionId: string, item: AgentInputQueuedMessage) => void;
  getSchedulerRunSignal?: (sessionId: string, item: AgentInputQueuedMessage) => AbortSignal | undefined;
  onAcceptedQueuedMessage?: (
    sessionId: string,
    item: AgentInputQueuedMessage,
    restoredFromSnapshot?: boolean,
  ) => void | Promise<void>;
  onSteerAccepted?: (sessionId: string, item: AgentInputQueuedMessage) => void | Promise<void>;
  onPeerSteerUncertain?: (sessionId: string, item: AgentInputQueuedMessage) => void | Promise<void>;
  onPeerDeliveryUncertain?: (sessionId: string, item: AgentInputQueuedMessage) => void | Promise<void>;
  onPeerSteerReconciled?: (sessionId: string, item: AgentInputQueuedMessage) => void | Promise<void>;
  onPeerSteerReclaimed?: (sessionId: string, item: AgentInputQueuedMessage) => void | Promise<void>;
  onQueueRestored?: (sessionId: string) => void;
  onPeerDeliveryNotHandedOff?: (sessionId: string, item: AgentInputQueuedMessage) => void | Promise<void>;
  workerInputs?: WeakSet<object>;
  bindSchedulerRetryDispatch?: (sessionId: string, runId: string, attemptToken: number, clientId: string,
    autoResume: boolean, turn: { sessionInstanceId: string; turnGeneration: number }) => (() => void) | undefined;
  onDispatchedUserTurn?: (
    sessionId: string,
    item: AgentInputQueuedMessage,
    preVendorDispatchAt: number,
    queueHeadAttemptToken?: number,
  ) => void | Promise<void>;
  noteSessionClearBoundary?: (sessionId: string, clearedAt: string | number) => void;
  transferQueueAttachments?: (sessionId: string, from: string, to: string) => void;
  onDiscardedQueuedMessage?: (sessionId: string, item: AgentInputQueuedMessage, opts?: { mergedInto?: string; admissionFailed?: true; expired?: true; sealDelivery?: true }) => void;
  onAutoResumeDispatchFailed?: (sessionId: string, item: AgentInputQueuedMessage) => void;
  describeQueueBehindDispatch?: (
    sessionId: string,
    item: AgentInputQueuedMessage,
    pendingQueue: readonly AgentInputQueuedMessage[],
  ) => string | null;
  onUiRetry?: (
    sessionId: string,
    clientId: string,
    source: 'manual' | 'auto',
    attemptToken?: number,
  ) => void;
  onSchedulerQueueHeadRetryClaim?: (
    sessionId: string,
    clientId: string,
    runId: string,
    attemptToken?: number,
  ) => void;
  onUserAction?: (sessionId: string) => void;
  onUserEnqueue?: (sessionId: string) => void;
  onOwnerMessage?: (sessionId: string, item: AgentInputQueuedMessage) => void;
  previewQueuedUserTurn?: (sessionId: string, item: AgentInputQueuedMessage) => void;
  onAutomaticEnqueue?: (sessionId: string, item?: AgentInputQueuedMessage, preserveLiveQuota?: boolean) => void;
  onQueueEmptied?: (sessionId: string) => void;
  hasPendingCredentialSwitch?: (sessionId: string) => boolean;
  persistQueueSnapshot?: (
    sessionId: string,
    items: AgentInputQueueSnapshotItem[],
    orcaReportsStopped?: boolean,
    queuePausedByUser?: boolean,
    verifyEditCommit?: () => Promise<boolean>,
  ) => void | Promise<void>;
  loadClearBoundary?: (sessionId: string) => Promise<unknown>;
  loadQueueSnapshot?: (sessionId: string) => Promise<AgentInputQueuedMessage[] | AgentInputQueueSnapshotState>;
  getPersistedClientIds?: (sessionId: string, clientIds: string[], batchRecoveryIds?: ReadonlySet<string>) => Promise<Set<string>>;
  readPersistedInputReceipts?: (sessionId: string, clientIds: string[]) => Promise<Map<string, 'accepted' | 'removed' | 'absent'>>;
  verifyRestoredPeerQueueItems?: (
    sessionId: string,
    items: readonly AgentInputQueuedMessage[],
  ) => Promise<Map<string, { action: 'allow'; updatedText?: string } | { action: 'discard'; reason: string } | { action: 'keep'; uncertain?: true }>>;
  validatePeerDequeue?: (
    sessionId: string,
    item: AgentInputQueuedMessage,
    mode: 'turn' | 'steer',
  ) => Promise<{ action: 'allow'; updatedText?: string } | { action: 'discard'; reason: string } | { action: 'defer'; reason: string }>;
  getQueueAttachmentReceipts?: (sessionId: string, clientId: string) => QueuedAttachmentReceipt[];
  restoreQueueAttachments?: (sessionId: string, clientId: string, receipts: QueuedAttachmentReceipt[]) => void;
  restoreLocalTaskActionGuard?: (
    sessionId: string,
    item: AgentInputQueuedMessage,
    auth: PersistedLocalTaskActionAuth,
    loadedSnapshot?: unknown,
  ) => TaskActionDeliveryGuard | undefined;
  isOrcaPeerCollabEnabled?: () => boolean;
}

interface QueuedReplayBatch {
  source: string;
  followers: AgentInputQueuedMessage[];
}

interface ActiveTurn {
  latestSteeringClientId?: string;
  pendingSteerAcceptance?: Promise<boolean>;
  replyInputClientIds?: string[];
  deliveredInputs?: DeliveredTurnInput[];
  completeSilentHandoffOnAcceptance?: (items: readonly AgentInputQueuedMessage[]) => void;
  provenanceComplete?: boolean;
  item: AgentInputQueuedMessage | null;
  bypassQueuePause?: boolean;
  batchItems?: AgentInputQueuedMessage[];
  batchPersistedClientIds?: Set<string>;
  queueOrderAtPickup?: string[];
  skippedDeferredReport?: boolean;
  persistingClientId?: string;
  delivery: AgentInputDelivery;
  messageUuid: string;
  createdAt: string;
  generation: number;
  clearBoundaryMs: number | null;
  persisted: boolean;
  persisting: boolean;
  sendStarted: boolean;
  dispatchLifecycle: ActiveTurnDispatchLifecycle;
  pendingTerminalEvent: ActiveTurnTerminalEvent | null;
  continuationOwnerClientId: string | null;
  controlKind?: 'compact';
  vendorTurnGeneration: number | null;
  dispatchedInstanceId?: string | null;
  reservedInstanceId?: string | null;
  workerRecoverySource?: {
    runtime: object;
    item: AgentInputQueuedMessage;
    signal: AbortSignal;
    recoveryAbandonment: number;
  };
  workerSteerPersistenceError?: string;
  preContinuationVendorTurnGeneration?: number | null;
  providerGroupReconnect?: AutoResumeInfo;
  reconnectRecovery?: AbortController;
  liveQuotaSendPending?: boolean;
  reopenQuotaOfferCaptured?: boolean;
  schedulerAccepted?: boolean;
  stopped?: boolean;
  stoppedByUser?: boolean;
  stopPreservedQueue?: boolean;
  stopPauseResumeEpoch?: number;
  stopFailed?: boolean;
  stopOutcome?: Promise<boolean>;
  settleUnpersistedOnStop?: SessionInputState;
  unpersistedStoppedSettled?: boolean;
  outcomeUnknown?: boolean;
  sendRejected?: boolean;
}

interface PendingCompactRequest {
  createOpts: AgentInputCreateOpts;
  userName?: string;
  beforeMutation?: () => Promise<void>;
  waitForClientIds: string[];
}

type ActiveTurnDispatchLifecycle =
  'preparing' | 'awaiting-dispatch-hooks' | 'sending' | 'dispatched';

type ActiveTurnTerminalEvent =
  | { type: 'done' }
  | {
      type: 'error';
      message?: string;
      signals?: Omit<InterruptedTurnErrorSignals, 'message'>;
      resumableCandidate?: boolean;
      sleepHeld?: boolean;
      supersededByUser?: boolean;
    };

type AgentInputSendFailure = Extract<
  AgentInputSendResult,
  { accepted: false } | { dispatched: false }
>;

interface PeerSteerCorrelation {
  messageUuid: string;
  sessionInstanceId: string | null;
  turnGeneration: number | null;
}

interface SessionInputState {
  lastUserActionAt: number | null;
  queuedRoute: Pick<AgentInputCreateOpts, 'model' | 'providerId' | 'effort' | 'fastMode'> | null;
  pendingQueue: AgentInputQueuedMessage[];
  handoffFirstInputClientId?: string;
  unsentInputs: Map<string, RetainedUnsentInput>;
  pendingCompacts: PendingCompactRequest[];
  steeringQueueClientIds: string[];
  steeringRequestTokens: Map<string, symbol>;
  inFlightPeerSteerCorrelations: Map<string, PeerSteerCorrelation>;
  directSteeringItems: AgentInputQueuedMessage[];
  acceptedSteersByUuid: Map<
    string,
    {
      item: AgentInputQueuedMessage;
      generation: number;
      clearBoundaryMs: number | null;
      vendorTurnGeneration: number | null;
      messageUuid: string;
    }
  >;
  retractedSteerUuids: Set<string>;
  pendingSteerRetractions: Promise<void>[];
  lastStopPreservedQueue: boolean;
  lastStopPauseQueue: boolean;
  queueResumeEpoch: number;
  queuePaused: boolean;
  orcaReportsStopped?: boolean;
  queuePausedByRestore: boolean;
  startupDispatch?: { clientId: string; phase: 'writing' | 'released' | 'interrupted' };
  uncertainDeliveryClientId: string | null;
  settledUncertainPeerClientIds: Set<string>;
  isolatedUncertainPeerClientIds: Set<string>;
  mergedPeerTargets: Map<string, string>;
  reconcilingPeerClientIds: Map<string, Promise<ReconcileUncertainPeerSteerResult>>;
  queueExpanded: boolean;
  queueInteractionLocks: string[];
  executionPausedByOwner: boolean;
  executionPauseWriteHolders: number;
  interactionLocksPreservedOnStop: string[];
  queueEditLocks: Map<string, Set<string>>;
  pendingEdits: Map<string, { snapshot?: QueueEditConfirmation; restored?: boolean }>;
  queueAbortPending: boolean;
  activeTurn: ActiveTurn | null;
  providerContinuationCandidate?: { turn: ActiveTurn; sessionIdentity: object };
  error: string | null;
  detachedSteerPersistenceError: {
    message: string;
    recoveryClientId?: string;
  } | null;
  errorReason: string | null;
  errorInstanceId?: string;
  errorPersistBinding: { message: string; persistId: string } | null;
  errorCanContinue: boolean;
  toolLoop: AgentInputToolLoopDetails | null;
  outputLimit: OutputLimitDetails | null;
  actionRequired?: AcpActionRequiredDetails;
  stickyError: string | null;
  autoResumePending: AutoResumeInfo | null;
  autoResumeAttemptToken: number | null;
  workerRecoveryAbandonment: number;
  usageLimitWait: {
    resumeAt: number | null;
    token: number;
    recovery: NonNullable<AgentInputRecovery>;
  } | null;
  networkRecoveryWait: {
    sleepHeld?: boolean;
    expiresAt: number | null;
    reason: AgentInputNetworkRecoveryReason | null;
    token: number;
    recovery: NonNullable<AgentInputRecovery>;
  } | null;
  providerGroupSwitchHold: {
    id: number;
    recovery: NonNullable<AgentInputRecovery>;
    cause: AutoResumeAgentSwitchCause;
    info: AutoResumeInfo;
  } | null;
  remoteStartupLease: {
    clientId: string;
    agentDeviceId: string;
    ownerScope: string | null;
    deadlineAt: number;
    used: number;
    attemptToken: number;
    timer: ReturnType<typeof setTimeout> | null;
    offRecovered: (() => void) | null;
    abortController: AbortController;
    errorMessage: string;
    info: AutoResumeInfo;
    awaitingWake: boolean;
  } | null;
  remoteStartupSessionTotal: number;
  recovery: AgentInputRecovery;
  drainScheduled: boolean;
  drainWakeupGeneration: number;
  steerBlockedDrainContext: ReturnType<typeof AsyncLocalStorage.snapshot> | null;
  pendingExternalTerminalDone: boolean;
  pendingExternalTerminalDoneTimer: ReturnType<typeof setTimeout> | null;
  abortBoundaryToken: symbol | null;
  abortReconcileRetryTimer: ReturnType<typeof setTimeout> | null;
  sessionRunningRetryTimer: ReturnType<typeof setTimeout> | null;
  sessionRunningRetryGeneration: number | null;
  sessionRunningRetryOwnerKey: string | ActiveTurn | null;
  sessionRunningRetryDelayMs: number | null;
  sessionRunningRetryToken: symbol | null;
  sessionRunningRetrySource: EngineTurnRef | null;
  staleLiveIdleSinceMs: number | null;
  staleLiveIdleTurn: EngineTurnRef | null;
  staleLiveIdleDelayMs: number;
  fencedStaleTerminal: { instanceId: string; generation: number } | null;
  settledStop: { instanceId: string; generation: number } | null;
  suppressedTerminalError: {
    instanceId: string;
    generation: number;
    reason: string;
  } | null;
  credentialSwitchWait: { clientId: string; blockedBySessionIds: string[] } | null;
  credentialSwitchRetryTimer: ReturnType<typeof setTimeout> | null;
  credentialSwitchRetryGeneration: number | null;
  botCapabilityRefreshVersion: number;
  recentEnqueuedClientIds: string[];
  withdrawnQueueClientIds: string[];
  generation: number;
  clearBoundaryMs: number | null;
}

interface PendingAutoResumeRecovery {
  sessionId: string;
  stateRef: SessionInputState;
  failureEpoch: number;
  recoveryOwner: 'interrupted' | 'quota-reset' | 'provider-group' | 'network-recovery';
  beforeDispatch?: () => Promise<void>;
  recovery: Extract<AgentInputRecovery, { kind: 'active-turn' }>;
  error: string | null;
  errorReason: string | null;
  errorInstanceId: string | undefined;
  errorPersistBinding: SessionInputState['errorPersistBinding'];
  toolLoop: AgentInputToolLoopDetails | null;
  outputLimit: OutputLimitDetails | null;
  actionRequired?: AcpActionRequiredDetails;
  stickyError: string | null;
  autoResumeInfo: AutoResumeInfo | null;
  attemptToken: number | null;
}

type InputBoundary = Pick<SessionInputState, 'generation' | 'clearBoundaryMs' | 'fencedStaleTerminal'>;

function createInitialInputState(
  generation = 0,
  clearBoundaryMs: number | null = null,
  fencedStaleTerminal: { instanceId: string; generation: number } | null = null,
  settledStop: { instanceId: string; generation: number } | null = null,
): SessionInputState {
  return {
    lastUserActionAt: null,
    queuedRoute: null,
    pendingQueue: [],
    unsentInputs: new Map(),
    pendingCompacts: [],
    steeringQueueClientIds: [],
    steeringRequestTokens: new Map(),
    inFlightPeerSteerCorrelations: new Map(),
    directSteeringItems: [],
    acceptedSteersByUuid: new Map(),
    retractedSteerUuids: new Set(),
    pendingSteerRetractions: [],
    lastStopPreservedQueue: false,
    lastStopPauseQueue: false,
    queueResumeEpoch: 0,
    queuePaused: false,
    queuePausedByRestore: false,
    uncertainDeliveryClientId: null,
    settledUncertainPeerClientIds: new Set(),
    isolatedUncertainPeerClientIds: new Set(),
    mergedPeerTargets: new Map(),
    reconcilingPeerClientIds: new Map(),
    queueExpanded: false,
    queueInteractionLocks: [],
    executionPausedByOwner: false,
    executionPauseWriteHolders: 0,
    interactionLocksPreservedOnStop: [],
    queueEditLocks: new Map(),
    pendingEdits: new Map(),
    queueAbortPending: false,
    activeTurn: null,
    error: null,
    detachedSteerPersistenceError: null,
    errorReason: null,
    errorPersistBinding: null,
    errorCanContinue: false,
    toolLoop: null,
    outputLimit: null,
    stickyError: null,
    autoResumePending: null,
    autoResumeAttemptToken: null,
    workerRecoveryAbandonment: 0,
    usageLimitWait: null,
    networkRecoveryWait: null,
    providerGroupSwitchHold: null,
    remoteStartupLease: null,
    remoteStartupSessionTotal: 0,
    recovery: null,
    drainScheduled: false,
    drainWakeupGeneration: 0,
    steerBlockedDrainContext: null,
    pendingExternalTerminalDone: false,
    pendingExternalTerminalDoneTimer: null,
    abortBoundaryToken: null,
    abortReconcileRetryTimer: null,
    sessionRunningRetryTimer: null,
    sessionRunningRetryGeneration: null,
    sessionRunningRetryOwnerKey: null,
    sessionRunningRetryDelayMs: null,
    sessionRunningRetryToken: null,
    sessionRunningRetrySource: null,
    staleLiveIdleSinceMs: null,
    staleLiveIdleTurn: null,
    staleLiveIdleDelayMs: SESSION_RUNNING_RETRY_DELAY_MS,
    fencedStaleTerminal,
    settledStop,
    suppressedTerminalError: null,
    credentialSwitchWait: null,
    credentialSwitchRetryTimer: null,
    credentialSwitchRetryGeneration: null,
    botCapabilityRefreshVersion: 0,
    recentEnqueuedClientIds: [],
    withdrawnQueueClientIds: [],
    generation,
    clearBoundaryMs,
  };
}

function isUsageLimitCandidateCurrent(state: SessionInputState, token?: number): boolean {
  const wait = state.usageLimitWait;
  return (
    wait !== null &&
    (token === undefined || wait.token === token) &&
    wait.recovery === state.recovery &&
    state.error !== null &&
    state.autoResumePending === null
  );
}

function isUsageLimitWaitLive(state: SessionInputState, token?: number): boolean {
  return state.usageLimitWait?.resumeAt != null && isUsageLimitCandidateCurrent(state, token);
}

function isNetworkRecoveryCandidateCurrent(state: SessionInputState, token?: number): boolean {
  const wait = state.networkRecoveryWait;
  return (
    wait !== null &&
    (token === undefined || wait.token === token) &&
    wait.recovery === state.recovery &&
    state.error !== null &&
    state.autoResumePending === null
  );
}

function isNetworkRecoveryWaitLive(state: SessionInputState, token?: number): boolean {
  return (
    state.networkRecoveryWait?.expiresAt != null &&
    state.networkRecoveryWait?.reason != null &&
    isNetworkRecoveryCandidateCurrent(state, token)
  );
}

function providerGroupSwitchHoldInfo(
  cause: AutoResumeAgentSwitchCause,
  error: string | undefined,
  progress: { attempt: number; maxAttempts: number; providerRestarting?: true } | null,
): AutoResumeInfo {
  const base = error ? { error } : {};
  return progress
    ? {
        ...base,
        attempt: progress.attempt,
        maxAttempts: progress.maxAttempts,
        sessionTotal: 0,
        ...(progress.providerRestarting ? { providerRestarting: true as const } : {}),
      }
    : { ...base, attempt: 0, maxAttempts: 0, sessionTotal: 0, groupSwitchPending: { cause } };
}

function isProviderGroupSwitchHoldLive(state: SessionInputState): boolean {
  const hold = state.providerGroupSwitchHold;
  return (
    hold !== null &&
    hold.recovery === state.recovery &&
    state.error !== null &&
    state.autoResumePending === null
  );
}

interface EngineTurnRef {
  activeTurn: ActiveTurn | null;
  instanceId: string | null;
  generation: number | null;
}

function compareEngineTurnIds(a: EngineTurnRef, b: EngineTurnRef): 'same' | 'different' | 'unknown' {
  if (a.instanceId === null || b.instanceId === null || a.generation === null || b.generation === null) return 'unknown';
  return a.instanceId === b.instanceId && a.generation === b.generation ? 'same' : 'different';
}

function readSessionInstanceId(identity: object | null | undefined): string | null {
  if (!identity || typeof identity !== 'object') return null;
  const id = (identity as { instanceId?: unknown }).instanceId;
  return typeof id === 'string' && id.length > 0 ? id : null;
}

export function isMatchingFencedStaleTerminal(
  fence: { instanceId: string; generation: number } | null | undefined,
  meta?: { sessionTurnGeneration?: number; sessionInstanceId?: string },
): boolean {
  if (!fence) return false;
  return (
    typeof meta?.sessionTurnGeneration === 'number' &&
    typeof meta.sessionInstanceId === 'string' &&
    meta.sessionInstanceId === fence.instanceId &&
    meta.sessionTurnGeneration <= fence.generation
  );
}
function stripHostOwnedQueueMarkers(item: AgentInputQueuedMessage): AgentInputQueuedMessage {
  const cleaned = stripUncertainPeerSteerState(item);
  if (
    cleaned.held === undefined
    && cleaned.pendingBatchDispatch === undefined
    && cleaned.deliveryUncertain === undefined
  ) return cleaned;
  const {
    held: _held,
    pendingBatchDispatch: _pending,
    deliveryUncertain: _deliveryUncertain,
    ...rest
  } = cleaned;
  return rest;
}

function captureOriginalSyntheticTrigger(item: AgentInputQueuedMessage): AgentInputQueuedMessage {
  return {
    ...item,
    originalSyntheticTrigger: syntheticTriggerKind(item.text) ?? undefined,
  };
}

function stampHostAcceptedAt(
  item: AgentInputQueuedMessage,
  clearBoundaryMs: number | null,
): AgentInputQueuedMessage {
  const minimumPostClearAt = clearBoundaryMs === null ? 0 : clearBoundaryMs + 1;
  return { ...item, hostAcceptedAtMs: Math.max(Date.now(), minimumPostClearAt) };
}

function normalizeRestoredSyntheticTrigger(item: AgentInputQueuedMessage): AgentInputQueuedMessage {
  if (item.originalSyntheticTrigger === 'continue' || item.originalSyntheticTrigger === 'generic') {
    return item;
  }
  return captureOriginalSyntheticTrigger(item);
}

type PersistAcceptedUserMessageResult = 'persisted' | 'stale' | 'failed';

export type ControlSteerOutcome = 'steered' | 'queued' | 'not-attempted' | 'rejected';

export type ControlSteerFallbackReason =
  | 'NO_ACTIVE_TURN'
  | 'STEER_UNSUPPORTED'
  | 'INPUT_BOUNDARY_BUSY'
  | 'STEER_NOT_INSERTED';

export type ControlSteerDetailOutcome =
  | { kind: 'steered' }
  | { kind: 'uncertain'; reason: 'STEER_UNCERTAIN'; isolated: boolean }
  | { kind: 'rejected'; reason: 'STEER_REJECTED'; message: string }
  | { kind: 'fallback'; reason: ControlSteerFallbackReason }
  | { kind: 'gone' };

export interface UncertainPeerSteerConfirmation {
  clientId: string;
  messageUuid?: string;
  sessionInstanceId?: string;
  turnGeneration?: number;
  outcome: 'confirmed';
}

export type PeerDeliveryReceiptState =
  | 'accepted'
  | 'merged'
  | 'removed'
  | 'absent'
  | 'uncertain'
  | 'unconfigured'
  | 'read-error';

export type MergePeerQueuedMessagesResult =
  | {
      ok: true;
      survivorClientId: string;
      mergedClientIds: string[];
      projection: AgentInputProjection;
      rollback?: () => void;
    }
  | {
      ok: false;
      reason: PeerQueueMergeRejectReason | 'BUSY' | 'NOT_ADJACENT' | 'PEER_COLLAB_DISABLED' | 'EMPTY_MESSAGE';
      projection: AgentInputProjection;
    };

export type ReconcileUncertainPeerSteerResult =
  | { applied: true; clientId: string; status: 'confirmed' }
  | {
      applied: false;
      reason:
        | 'not-found'
        | 'correlation-unavailable'
        | 'turn-mismatch'
        | 'instance-mismatch'
        | 'uuid-mismatch'
        | 'durable-receipt-unavailable'
        | 'already-removed'
        | 'already-settled';
    };

interface SteerObservation {
  providerAccepted: AgentInputQueuedMessage | null;
  policyBlocked: boolean;
  attempted: boolean;
  controlBlockedBeforeDispatch?: boolean;
  failureReason?: ControlSteerFallbackReason | 'STEER_REJECTED' | 'STEER_UNCERTAIN';
  failureMessage?: string;
  uncertainIsolated?: boolean;
  releaseUnsent?: () => void;
  finishAcceptance?: () => void;
}

interface SteerOptions {
  beforeMutation?: () => Promise<void>;
  removeFromQueue?: boolean;
  touchUserSend?: boolean;
  fallbackToTurn?: boolean;
  expectedTurnSession?: object;
  expectedTurnGeneration?: number;
  controlInput?: { fromQueue: boolean; touchUserSend?: boolean };
}

function isSafetyRefusalTurnFailure(
  message: string | null | undefined,
  signals?: Omit<InterruptedTurnErrorSignals, 'message'> & { stopReason?: string },
): boolean {
  if (signals?.reason === ACP_POLICY_REFUSAL_REASON) return false;
  return isSafetyRefusalStopReason(signals?.stopReason)
    || signals?.sdkError === 'content_filter'
    || signals?.codexErrorInfo === 'cyberPolicy'
    || signals?.codexErrorInfo === 'misalignmentPolicyViolation'
    || isProviderSafetyRefusalError(message ?? '', signals?.reason);
}

function isNoActiveTurnError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /\[NO_ACTIVE_TURN\]|no active .*turn|has no active turn/i.test(msg);
}

function isStaleTurnError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /\[STALE_TURN\]/i.test(msg);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isTurnDispatchUnconfirmedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const rec = err as { name?: unknown; code?: unknown };
  return rec.code === 'TURN_DISPATCH_UNCONFIRMED' || rec.name === 'TurnDispatchUnconfirmedError'
    || isTurnOutcomeUnknownError(err);
}

function isTurnOutcomeUnknownError(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === 'TURN_OUTCOME_UNKNOWN';
}

function isSessionRunningSendFailure(result: AgentInputSendFailure): boolean {
  return result.kind === 'host-send' && result.code === 'SESSION_RUNNING';
}

function isCredentialSwitchBusySendFailure(
  result: AgentInputSendFailure,
): result is Extract<AgentInputSendResult, { kind: 'host-send' }> & { code: 'CREDENTIAL_SWITCH_BUSY' } {
  return result.kind === 'host-send' && result.code === 'CREDENTIAL_SWITCH_BUSY';
}

function markPendingTerminalSupersededByUser(active: ActiveTurn | null): void {
  const pending = active?.pendingTerminalEvent;
  if (pending?.type !== 'error' || pending.resumableCandidate !== true) return;
  pending.supersededByUser = true;
}

function recordPendingTerminalEvent(active: ActiveTurn, event: ActiveTurnTerminalEvent): void {
  if (event.type === 'error') {
    const held = active.pendingTerminalEvent?.type === 'error' && active.pendingTerminalEvent.sleepHeld === true;
    active.pendingTerminalEvent = held ? { ...event, sleepHeld: true } : event;
    return;
  }
  if (!active.pendingTerminalEvent) {
    active.pendingTerminalEvent = event;
  }
}

function tailRecoveryKey(tail: AgentInputTailRecovery | undefined): string {
  return tail ? `${tail.id}:${tail.action}` : '';
}

function requiresTailRecoveryChange(error: string): boolean {
  return requiresAgentErrorConfigurationChange(error) || error.includes('[REMOTE_AGENT_MEMBER_BUDGET_PAUSED]')
    || error.includes('[REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED]')
    || isImageInputUnsupportedError(error);
}

function clearErrorProjectionSignals(
  state: Pick<SessionInputState, 'errorReason' | 'errorInstanceId' | 'errorPersistBinding' | 'toolLoop' | 'outputLimit' | 'actionRequired' | 'errorCanContinue'>,
): void {
  state.errorReason = null;
  delete state.actionRequired;
  state.errorInstanceId = undefined;
  state.errorPersistBinding = null;
  state.toolLoop = null;
  state.outputLimit = null;
  state.errorCanContinue = false;
}

function setErrorProjectionSignals(
  state: Pick<SessionInputState, 'errorReason' | 'errorInstanceId' | 'toolLoop' | 'outputLimit' | 'actionRequired' | 'errorCanContinue'>,
  signals?: Omit<InterruptedTurnErrorSignals, 'message'>,
): void {
  state.errorInstanceId = signals?.errorInstanceId;
  state.errorReason =
    typeof signals?.reason === 'string' && signals.reason.length > 0 ? signals.reason : null;
  state.actionRequired = state.errorReason === ACP_ACTION_REQUIRED_REASON ? signals?.actionRequired : undefined;
  state.toolLoop = parseAgentInputToolLoopDetails(signals?.toolLoop) ?? null;
  state.outputLimit = parseOutputLimitDetails(signals?.outputLimit) ?? null;
  state.errorCanContinue = false;
}

function isActiveTurnDispatched(active: ActiveTurn): boolean {
  return active.dispatchLifecycle === 'dispatched';
}

function isSchedulerOriginItem(item: AgentInputQueuedMessage | null | undefined): boolean {
  return item?.origin?.kind === 'scheduler';
}

function isSchedulerManagedInput(item: AgentInputQueuedMessage | null | undefined): boolean {
  return isSchedulerOriginItem(item) && !isIndependentSchedulerOrigin(item?.origin);
}

function isScheduledQuotaRecovery(
  item: AgentInputQueuedMessage | null | undefined,
  message?: string,
  signals?: Omit<InterruptedTurnErrorSignals, 'message'>,
): boolean {
  return item?.origin?.kind === 'scheduler' && Boolean(item.origin.runId) &&
    isAccountUsageLimitError({ ...signals, message });
}

function isScheduledNetworkRecovery(
  item: AgentInputQueuedMessage | null | undefined,
  message?: string,
  signals?: Omit<InterruptedTurnErrorSignals, 'message'>,
): boolean {
  return item?.origin?.kind === 'scheduler' && Boolean(item.origin.runId) &&
    classifyNetworkRecoveryReason({ ...signals, message }) !== null;
}

function isScheduledRestartRecovery(
  item: AgentInputQueuedMessage | null | undefined,
  signals?: Omit<InterruptedTurnErrorSignals, 'message'>,
): boolean {
  return signals?.reason === 'remote_agent_restarted' &&
    item?.origin?.kind === 'scheduler' && Boolean(item.origin.runId);
}

function isAutomaticOriginItem(item: AgentInputQueuedMessage | null | undefined): boolean {
  return !isManualSchedulerContinuation(item) && isAutomaticInputOriginKind(item?.origin?.kind);
}

function hasPendingUserInput(state: SessionInputState | undefined): boolean {
  return state?.pendingQueue.some(item => !isAutomaticOriginItem(item) && !item.originalSyntheticTrigger) === true;
}

const manualSchedulerContinuation = Symbol('manual-scheduler-continuation');
const startupInterruptedContinuation = Symbol('startup-interrupted-continuation');
export function markManualSchedulerContinuation(item: AgentInputQueuedMessage): AgentInputQueuedMessage {
  return Object.assign(item, { [manualSchedulerContinuation]: true as const });
}
function isManualSchedulerContinuation(item: AgentInputQueuedMessage | null | undefined): boolean {
  return (item as (AgentInputQueuedMessage & { [manualSchedulerContinuation]?: true }) | undefined)?.[manualSchedulerContinuation] === true;
}

function isUiContinuationItem(item: AgentInputQueuedMessage): boolean {
  return (!isSchedulerOriginItem(item) || isManualSchedulerContinuation(item))
    && item.originalSyntheticTrigger === 'continue';
}

function isActiveTurnBeforeVendorDispatch(
  active: ActiveTurn,
  options?: { allowUnreservedHostSend?: boolean },
): boolean {
  return (
    !isActiveTurnDispatched(active) &&
    (!active.sendStarted ||
      active.persisting ||
      active.dispatchLifecycle === 'awaiting-dispatch-hooks' ||
      (options?.allowUnreservedHostSend === true && !active.persisted && active.vendorTurnGeneration === null))
  );
}

function isSendDispatched(
  result: AgentInputSendResult,
): result is Extract<AgentInputSendResult, { kind: 'session-dispatch'; dispatched: true }> {
  return result.kind === 'session-dispatch' && result.dispatched;
}

function sendFailureMessage(result: AgentInputSendFailure): string {
  if (result.kind === 'host-send') return result.actionRequired ? result.message : `${result.code}: ${result.message}`;
  return `${result.reason}: ${result.message}`;
}

const REMOTE_COMPAT_QUEUE_REFUSAL = 'REMOTE_COMPAT_MODE_UNSUPPORTED';
const MAX_UNSENT_INPUTS = 4;
type RetainedUnsentInput = UnsentInput<AgentInputQueuedMessage> & { byokBindingRemoved?: true };

type SnapshotQueueItem = AgentInputQueueSnapshotItem & { dispatchRefusal?: unknown; startupDispatchPending?: true };

function sendFailureLogFields(result: AgentInputSendFailure): Record<string, unknown> {
  if (result.kind === 'host-send') {
    return {
      kind: result.kind,
      code: result.code,
      ...(result.actionRequired ? { reason: ACP_ACTION_REQUIRED_REASON } : { message: result.message }),
    };
  }
  return {
    kind: result.kind,
    source: result.source,
    reason: result.reason,
    context: result.context,
    message: result.message,
  };
}

function isHostGeneratedSteerItem(item: AgentInputQueuedMessage): boolean {
  if (item.autoResume === true || item.agentOmitsTriggerPrefix === true) return true;
  return isSyntheticTriggerText(item.text.trimStart())
    || isSyntheticTriggerText((item.persistedContent ?? '').trimStart());
}

function canKeepUnsentInput(item: AgentInputQueuedMessage): boolean {
  return item.clientId.length <= 256
    && !isAutomaticOriginItem(item) && !isHostGeneratedSteerItem(item)
    && !item.sharedTaskAuthor && !item.sourcePlugin && !item.botTaskCoordination
    && !item.directSessionRecovery && !Object.hasOwn(item, TASK_ACTION_INPUT_GUARD)
    && !Object.hasOwn(item, MCP_APP_MESSAGE_GUARD)
    && !item.retrySourceClientId && !item.orcaReportDelivery;
}

function rebaseQueuedItemRoute(
  item: AgentInputQueuedMessage,
  route: Pick<AgentInputCreateOpts, 'model' | 'providerId' | 'effort' | 'fastMode'>,
): void {
  if (isSchedulerManagedInput(item)) return;
  item.model = route.model;
  item.createOpts.model = route.model;
  item.createOpts.providerId = route.providerId;
  item.createOpts.effort = route.effort;
  item.createOpts.fastMode = route.fastMode;
  if (route.effort) item.effort = route.effort;
}

function requiresOrcaReportPersistence(item: AgentInputQueuedMessage): boolean {
  return Boolean(item.orcaReportDelivery || item.orcaReportDeliveryFence === true
    || item.mergedDeliveryClientIds?.length);
}

function isManualUiOrigin(origin: AgentInputQueuedMessage['origin']): boolean {
  return !origin || ['desktop', 'scheduler'].includes((origin as { kind?: unknown }).kind as string);
}

function isDirectGroupAccountFailure(signals: InterruptedTurnErrorSignals): boolean {
  const reason = signals.reason;
  if (reason && reason !== UPSTREAM_OVERLOAD_REASON) return false;
  const decision = decideProviderGroupFailure(signals, 'run');
  return decision.action === 'switch' && decision.cool && !decision.connection;
}

function isDirectOrcaGroupRecoveryInput(item: AgentInputQueuedMessage, allowTrustedHostDirect?: boolean): boolean {
  return Boolean(item.createOpts.orcaRole && (item.sourcePlugin ||
    (!allowTrustedHostDirect && canRecoverDirectSessionOrigin(item.origin) &&
      typeof item.autoReviewUserText === 'object' && item.autoReviewUserText.kind === 'agent-request')));
}

type DirectInputReceipt = {
  generation: number;
  item: AgentInputQueuedMessage;
  signal: AbortSignal;
  confirmed: boolean;
  acpLeadTools?: Set<string>;
  acpLeadExecuted?: true;
};

export type DirectInputRecoveryReceipt = (() => void) & { confirm?: () => void };

export class AgentInputCoordinator {
  private readonly projectionHost = crypto.randomUUID();
  private readonly editLeases = new WeakMap<QueueEditHolder, string>();
  private projectionSequence = 0;
  private readonly terminalRecoveryOwners = new WeakMap<object, {
    instanceId: string; generation: number;
  }>();
  private readonly wakeReplayBlockedRecoveries = new WeakSet<object>();
  private readonly freshSessionInputs = new WeakSet<AgentInputQueuedMessage>();
  private readonly idleHeads = new WeakMap<SessionInputState, {
    head: AgentInputQueuedMessage;
    since: number;
    timer?: ReturnType<typeof setTimeout>;
  }>();
  private static readonly IDLE_HEAD_MS = 60_000;
  private readonly undispatchedQueueHeadRecoveries = new WeakSet<object>();
  private readonly inFlightPeerSteerClientIds = new Map<string, Map<string, number>>();
  private readonly undispatchedActiveTurnRecoveries = new WeakSet<object>();
  private readonly deliveryUncertainRecoveries = new WeakSet<object>();
  private readonly unknownOutcomeRecoveries = new WeakMap<object, ActiveTurn | null>();
  private readonly undeliveredActiveTurnRecoveries = new WeakSet<object>();
  private readonly directInputReceipts = new WeakMap<object, DirectInputReceipt>();
  private readonly providerGroupOnlyDirectInputs = new WeakSet<AgentInputQueuedMessage>();

  rememberDirectWorkerInput(runtime: object, generation: number, item: AgentInputQueuedMessage, signal: AbortSignal): () => void {
    if (item.createOpts.orcaRole !== 'worker' && !isOrcaPeerDeliveryItem(item)) return () => {};
    return this.rememberDirectInput(runtime, generation, item, signal);
  }

  rememberDirectLeadReport(runtime: object, generation: number, item: AgentInputQueuedMessage, signal: AbortSignal): DirectInputRecoveryReceipt {
    if (item.createOpts.orcaRole !== 'lead') return () => {};
    if ('agentKind' in runtime && runtime.agentKind === 'acp') {
      if (item.createOpts.remoteHostId || item.createOpts.agentDeviceId || item.sharedTaskAuthor ||
          ('remoteHostId' in runtime && runtime.remoteHostId) ||
          ('agentDeviceId' in runtime && runtime.agentDeviceId)) return () => {};
      const localReport = { ...item, createOpts: { ...item.createOpts, agentKind: 'acp' as const } };
      return this.rememberDirectInput(runtime, generation, localReport, signal, false, new Set());
    }
    return this.rememberDirectInput(runtime, generation, item, signal, true);
  }

  rememberDirectSessionInput(runtime: object, generation: number, item: AgentInputQueuedMessage, signal: AbortSignal,
    modes: NonNullable<AgentInputQueuedMessage['directSessionRecovery']>,
    options?: { allowTrustedHostDirect?: boolean }): DirectInputRecoveryReceipt {
    const trustedOrigin = canRecoverDirectSessionOrigin(item.origin)
      || Boolean(item.sourcePlugin)
      || options?.allowTrustedHostDirect === true;
    if (!trustedOrigin) return () => {};
    const groupOnly = isDirectOrcaGroupRecoveryInput(item, options?.allowTrustedHostDirect);
    if (item.createOpts.orcaRole && !groupOnly) return () => {};
    return this.rememberDirectInput(runtime, generation, { ...item, directSessionRecovery: modes }, signal, groupOnly);
  }

  private rememberDirectInput(runtime: object, generation: number, item: AgentInputQueuedMessage, signal: AbortSignal,
    groupOnly = false, acpLeadTools?: Set<string>): DirectInputRecoveryReceipt {
    if (groupOnly) {
      if (!('agentKind' in runtime) || (runtime.agentKind !== 'claude-code' && runtime.agentKind !== 'pi')) return () => {};
      this.providerGroupOnlyDirectInputs.add(item);
    }
    const receipt: DirectInputReceipt = { generation, item, signal, confirmed: !groupOnly, acpLeadTools };
    if (!signal.aborted) this.directInputReceipts.set(runtime, receipt);
    const revoke: DirectInputRecoveryReceipt = () => {
      if (this.directInputReceipts.get(runtime) === receipt) this.directInputReceipts.delete(runtime);
    };
    if (groupOnly) revoke.confirm = () => {
      if (this.directInputReceipts.get(runtime) === receipt) receipt.confirmed = true;
    };
    return revoke;
  }

  private readonly directAcpLeadRecoveries = new WeakMap<object, { runtime: object; receipt: DirectInputReceipt }>();

  noteDirectAcpLeadToolEvent(sessionId: string, event: AgentEvent): void {
    if (event.turnScope === 'background' || (event.type !== 'tool_use' && event.type !== 'tool_result')) return;
    const runtime = this.deps.getTurnSessionIdentity?.(sessionId);
    if (!runtime || !event.sessionInstanceId || event.sessionInstanceId !== readSessionInstanceId(runtime)) return;
    const receipt = this.directInputReceipts.get(runtime);
    const tools = receipt?.acpLeadTools;
    if (!receipt || !tools || receipt.acpLeadExecuted || receipt.signal.aborted ||
        receipt.generation !== event.sessionTurnGeneration ||
        receipt.generation !== this.deps.getTurnGeneration?.(sessionId)) return;
    const data = event.data as { toolUseId?: unknown; acpInputPatch?: unknown; summary?: unknown; toolUseIds?: unknown } | null;
    if (event.type === 'tool_use' && typeof data?.toolUseId === 'string' && data.acpInputPatch !== true) {
      tools.add(data.toolUseId);
    }
    if (event.type === 'tool_result' && data?.summary === 'done' && Array.isArray(data.toolUseIds) &&
        data.toolUseIds.some(id => tools.has(id))) {
      receipt.acpLeadExecuted = true;
      tools.clear();
    }
  }

  private isDirectAcpLeadRecoveryCurrent(sessionId: string, recovery: object): boolean {
    const direct = this.directAcpLeadRecoveries.get(recovery);
    if (!direct) return true;
    if (this.isExecutionPaused(sessionId)) return false;
    const runtime = this.deps.getTurnSessionIdentity?.(sessionId);
    const generation = this.deps.getTurnGeneration?.(sessionId);
    if (runtime !== direct.runtime) return !runtime || generation == null || generation === 0;
    return !direct.receipt.signal.aborted && generation === direct.receipt.generation;
  }

  isDirectAcpLeadUsageLimitRecovery(sessionId: string, token: number): boolean {
    const state = this.states.get(sessionId);
    return Boolean(state?.recovery && isUsageLimitCandidateCurrent(state, token) &&
      this.directAcpLeadRecoveries.has(state.recovery));
  }

  private readonly remoteAutoBridgeWaits = new Map<string, () => void>();
  private readonly states = new Map<string, SessionInputState>();
  private readonly pendingClears = new Map<string, InputBoundary>();
  private readonly evictedBoundaries = new Map<string, InputBoundary>();
  private readonly closedSessionLru = new Set<string>();
  private static readonly MAX_CLOSED_SESSION_STATES = 256;
  private static readonly DRAIN_BLOCKED_INFO_INTERVAL_MS = 30_000;
  private readonly lastDrainBlockedInfo = new Map<string, { gate: string; headClientId: string | null; atMs: number }>();
  private readonly queueHeadWaits = new WeakMap<NonNullable<AgentInputRecovery>, string | null>();
  private readonly codexAccountReadRetries = new WeakMap<AgentInputQueuedMessage, Map<string, CodexAccountReadRetry>>();
  private readonly unverifiedCodexAccountReadRetries = new WeakSet<AgentInputQueuedMessage>();
  private readonly explicitlyResumedUnverifiedCodex = new WeakSet<AgentInputQueuedMessage>();
  private readonly tailFailureEpochs = new WeakMap<SessionInputState, number>();
  private readonly emittedTailRecoveries = new WeakMap<SessionInputState, string>();
  private readonly tailRecoveryIds = new WeakMap<SessionInputState, {
    epoch: number; queueHead: AgentInputRecovery; detached: object | null; error: string; id: string;
  }>();
  private readonly workerSubscriptionRetryUsed = new WeakSet<AgentInputQueuedMessage>();
  private readonly localAcpStartupRetries = new WeakMap<AgentInputQueuedMessage, NonNullable<AgentInputRecovery>>();
  private readonly localAcpRetryGenerations = new WeakMap<AgentInputQueuedMessage, number>();
  private readonly voiceDictationNoteAppliedItems = new WeakSet<AgentInputQueuedMessage>();
  private readonly remoteAccountFallbackUsed = new WeakSet<AgentInputQueuedMessage>();
  private readonly materializedPeerSteerIntents = new WeakMap<AgentInputQueuedMessage, 'drop' | 'keep-pause' | 'keep'>();
  private readonly databaseRetryAttempts = new WeakMap<AgentInputQueuedMessage, number>();
  private readonly backgroundWaitSteerAttempts = new WeakSet<AgentInputQueuedMessage>();
  private readonly botRouteIdleWaits = new WeakMap<AgentInputQueuedMessage, () => boolean>();
  private readonly botCapabilityRefreshWaits = new WeakMap<AgentInputQueuedMessage, {
    waiting: boolean;
    timer: ReturnType<typeof setTimeout> | null;
  }>();
  private readonly sharedReconnectClaims = new Map<string, { clientId: string; runId?: string }>();
  private usageLimitWaitSeq = 0;
  private networkRecoveryWaitSeq = 0;
  private providerGroupSwitchHoldSeq = 0;
  private remoteStartupAttemptSeq = 0;
  private readonly steerAbortControllers = new Map<string, Map<string, AbortController>>();
  private readonly steerRequestLineages = new Map<
    string,
    Map<string, { latestToken: symbol; unsettledTokens: Set<symbol> }>
  >();
  private readonly inputBoundaryAbortControllers = new Map<
    string,
    { generation: number; controller: AbortController }
  >();
  private readonly restoredQueueSessions = new Set<string>();
  private readonly restoredUsageLimitRecoveries = new WeakSet<object>();
  private readonly childTaskRecoveryFailureKinds = new WeakMap<object, ChildTaskTerminalFailureKind | null>();
  private readonly quotaScheduleOrigins = new WeakMap<object, NonNullable<AgentInputQueuedMessage['origin']>>();
  private readonly acceptedHistoryReplays = new WeakSet<AgentInputQueuedMessage>();
  private readonly persistedBatchFollowers = new WeakMap<AgentInputQueuedMessage, QueuedReplayBatch>();
  private readonly replayBatches = new WeakMap<AgentInputQueuedMessage, QueuedReplayBatch>();
  private readonly retrySwitchRevisions = new WeakMap<AgentInputQueuedMessage, number>();
  private readonly scheduledQuotaRetryItems = new WeakSet<object>();
  private readonly reconnectRecoveryNotes = new WeakMap<NonNullable<AgentInputRecovery> | AgentInputQueuedMessage, string>();
  private readonly accountLimitRecoveries = new WeakSet<object>();
  private readonly restorePauseBypassItems = new WeakSet<AgentInputQueuedMessage>();
  private readonly pauseBypassInputs = new WeakSet<AgentInputQueuedMessage>();
  private readonly failedQueueHeads = new WeakSet<AgentInputQueuedMessage>();
  private readonly notedFailedQueueHeads = new WeakSet<AgentInputQueuedMessage>();
  private readonly orcaBatchDispatch = new WeakMap<AgentInputQueuedMessage, 'preparing' | 'unconfirmed'>();
  private readonly restoredUnconfirmedBatch = new WeakSet<AgentInputQueuedMessage>();
  private readonly restoredQueueItems = new WeakSet<AgentInputQueuedMessage>();
  private readonly queuedRemoteCompatRefusals = new WeakSet<AgentInputQueuedMessage>();
  private readonly manualUiInputs = new WeakMap<AgentInputQueuedMessage, 'local' | 'device-link'>();
  private readonly priorityInputs = new WeakSet<AgentInputQueuedMessage>();
  private readonly ownerManualCompanionFailoverItems = new WeakSet<AgentInputQueuedMessage>();
  private readonly localSessionReconnectTargets = new WeakMap<AgentInputQueuedMessage, Session>();
  private readonly restoredOrcaReports = new WeakSet<AgentInputQueuedMessage>();
  private readonly restoreAttempted = new Set<string>();
  private readonly queueRestorePromises = new Map<string, Promise<void>>();
  private readonly lastQueueSnapshotJson = new Map<string, string>();
  private readonly latestSnapshotPersistPromises = new Map<string, Promise<void>>();
  private readonly pendingAutoResumeRecoveries = new Map<string, PendingAutoResumeRecovery>();
  private readonly reconnectRecoveries = new WeakMap<NonNullable<AgentInputRecovery>, ReconnectHandoff | 'accepted'>();
  private readonly acpTransientRebuildRecoveries = new WeakMap<
    NonNullable<AgentInputRecovery>,
    { runtimeSession: object | null; freshFirstBeatCatalog?: true; excluded?: true }
  >();
  private readonly poisonedAcpRuntimeSessions = new WeakSet<object>();
  private readonly acpUnreadableMediaRecoveries = new WeakSet<NonNullable<AgentInputRecovery>>();
  private readonly safetyRefusalRecoveries = new WeakSet<NonNullable<AgentInputRecovery>>();
  private readonly codexSharedLinkErrorSessions = new WeakSet<SessionInputState>();
  private readonly codexSharedLinkRetryItems = new WeakSet<AgentInputQueuedMessage>();
  private readonly safetyRefusalRetryMeta = new WeakMap<AgentInputQueuedMessage, { retryClientId?: string; refusedTurnClientId?: string }>();
  private readonly manualRetryClaims = new WeakMap<Extract<AgentInputRecovery, { kind: 'active-turn' }>, number>();
  private readonly byokManualRetryRecoveries = new WeakMap<AgentInputQueuedMessage, Extract<AgentInputRecovery, { kind: 'active-turn' }>>();
  private readonly autoResumeDispatchAttempts = new Map<string, number>();

  constructor(
    private readonly deps: AgentInputCoordinatorDeps,
    private readonly captureLiveQuotaRecovery?: (sessionId: string) => CapturedLiveQuotaRecovery | undefined,
  ) {}

  collectQueuedPayloadTexts(): string[] {
    const texts: string[] = [];
    for (const state of this.states.values()) {
      if (state.pendingQueue.length > 0) texts.push(JSON.stringify(state.pendingQueue));
      if (state.activeTurn?.batchItems) texts.push(JSON.stringify(state.activeTurn.batchItems));
      else if (state.activeTurn?.item) texts.push(JSON.stringify(state.activeTurn.item));
      if (state.directSteeringItems.length > 0) {
        texts.push(JSON.stringify(state.directSteeringItems));
      }
      if (state.recovery) texts.push(JSON.stringify(state.recovery));
    }
    return texts;
  }

  getDispatchedInput(sessionId: string, clientIds: readonly string[]) {
    const active = this.states.get(sessionId)?.activeTurn;
    if (!active?.item || !isActiveTurnDispatched(active)) return undefined;
    const item = (active.batchItems ?? [active.item]).find(member => clientIds.includes(member.clientId));
    if (!item) return undefined;
    const agentKind = this.deps.getAgentKind(sessionId);
    return agentKind ? { clientId: item.clientId, agentKind } : undefined;
  }

  getActiveInputClientId(sessionId: string, vendorGeneration?: number): string | null {
    const state = this.states.get(sessionId);
    const active = state?.activeTurn;
    if (!active) return null;
    if (vendorGeneration !== undefined && active.vendorTurnGeneration !== null
      && vendorGeneration !== active.vendorTurnGeneration) return null;
    return active.latestSteeringClientId ?? active.item?.clientId ?? null;
  }

  getPendingSteerAcceptance(sessionId: string, clientId: string, vendorGeneration?: number): Promise<boolean> | undefined {
    const active = this.states.get(sessionId)?.activeTurn;
    if (active?.latestSteeringClientId !== clientId || this.getActiveInputClientId(sessionId, vendorGeneration) !== clientId) return;
    return active.pendingSteerAcceptance;
  }

  private activeTurnDeliveredInputs(active: ActiveTurn): DeliveredTurnInput[] {
    if (active.deliveredInputs) return active.deliveredInputs.map((entry) => ({ ...entry }));
    const members = active.batchItems ?? (active.item ? [active.item] : []);
    const delivery = active.delivery === 'steer' ? 'steer' : 'turn';
    return members.map((member) => classifyDeliveredTurnInput(member, delivery));
  }

  private readDirectDeliveredTurnInput(
    sessionId: string,
    vendorTurnGeneration: number | null | undefined,
    runtimeOverride?: object | null,
    expectedInstanceId?: string,
  ): {
    input: DeliveredTurnInput;
    generation: number;
    sessionInstanceId: string | null;
  } | null {
    const runtime = runtimeOverride ?? this.deps.getTurnSessionIdentity?.(sessionId);
    if (!runtime) return null;
    const runtimeInstanceId = readSessionInstanceId(runtime);
    if (expectedInstanceId && runtimeInstanceId && expectedInstanceId !== runtimeInstanceId) {
      return null;
    }
    const receipt = this.directInputReceipts.get(runtime);
    if (!receipt || receipt.signal.aborted || !receipt.confirmed) return null;
    const targetGen = vendorTurnGeneration ?? this.deps.getTurnGeneration?.(sessionId);
    if (targetGen !== undefined && targetGen !== null && receipt.generation !== targetGen) {
      return null;
    }
    return {
      input: classifyDeliveredTurnInput(receipt.item, 'turn'),
      generation: receipt.generation,
      sessionInstanceId: runtimeInstanceId ?? expectedInstanceId ?? null,
    };
  }

  private readDeliveredInputsBeforeSteer(
    sessionId: string,
    state: SessionInputState,
    steerVendorTurnGeneration: number | null,
    steerRuntime: object | null | undefined,
  ): { inputs: DeliveredTurnInput[]; provenanceComplete: boolean } | null {
    const steerInstanceId = readSessionInstanceId(steerRuntime ?? this.deps.getTurnSessionIdentity?.(sessionId));
    const priorActive = state.activeTurn;
    if (priorActive && isActiveTurnDispatched(priorActive)) {
      const generationMatches =
        steerVendorTurnGeneration === null
          ? priorActive.vendorTurnGeneration === null
          : priorActive.vendorTurnGeneration === null || priorActive.vendorTurnGeneration === steerVendorTurnGeneration;
      const instanceMatches =
        !steerInstanceId || !priorActive.dispatchedInstanceId || priorActive.dispatchedInstanceId === steerInstanceId;
      if (generationMatches && instanceMatches) {
        const inputs = this.activeTurnDeliveredInputs(priorActive);
        return {
          inputs,
          provenanceComplete: priorActive.provenanceComplete ?? inputs.length > 0,
        };
      }
    }
    if (steerVendorTurnGeneration !== null) {
      const direct = this.readDirectDeliveredTurnInput(
        sessionId,
        steerVendorTurnGeneration,
        steerRuntime,
        steerInstanceId ?? undefined,
      );
      if (direct) {
        return {
          inputs: [direct.input],
          provenanceComplete: true,
        };
      }
    }
    return null;
  }

  capturePendingSilentHandoff(
    sessionId: string,
    meta: { sessionTurnGeneration?: number; sessionInstanceId?: string },
  ): ((persist: (clientId: string) => void) => void) | undefined {
    const active = this.states.get(sessionId)?.activeTurn;
    if (!active?.persisted || active.dispatchLifecycle !== 'sending' || active.stopped ||
        this.isFencedStaleTerminal(sessionId, meta) ||
        this.shouldIgnoreUnownedTerminal(active, meta, this.readObservedCurrentTurnTerminal(sessionId))) return;
    const generation = active.vendorTurnGeneration ?? this.deps.getTurnGeneration?.(sessionId);
    if (typeof generation === 'number' && typeof meta.sessionTurnGeneration === 'number' &&
        meta.sessionTurnGeneration !== generation) return;
    const runtime = this.deps.getTurnSessionIdentity?.(sessionId);
    const instanceId = readSessionInstanceId(runtime);
    if (meta.sessionInstanceId && instanceId && meta.sessionInstanceId !== instanceId) return;
    return persist => {
      active.completeSilentHandoffOnAcceptance ??= items => {
        if (runtime && this.deps.getTurnSessionIdentity?.(sessionId) !== runtime) return;
        for (const item of items) {
          if (classifyDeliveredTurnInputSource(item) === 'session') persist(item.clientId);
        }
      };
    };
  }

  getLocalCodexBodyLimitInput(
    sessionId: string, vendorTurnGeneration: number | undefined, sessionInstanceId: string | undefined,
  ): string | undefined {
    const active = this.states.get(sessionId)?.activeTurn;
    if (!sessionInstanceId || vendorTurnGeneration === undefined || !active?.item || active.stopped
      || !active.persisted || (active.dispatchLifecycle !== 'sending' && !isActiveTurnDispatched(active))
      || active.vendorTurnGeneration !== vendorTurnGeneration
      || active.preContinuationVendorTurnGeneration !== undefined || active.latestSteeringClientId
      || queuedDeviceInputOrigin(active.item) !== 'local') return;
    const instanceId = isActiveTurnDispatched(active)
      ? active.dispatchedInstanceId
      : readSessionInstanceId(this.deps.getTurnSessionIdentity?.(sessionId));
    if (instanceId !== sessionInstanceId) return;
    if (isActiveTurnDispatched(active) && !active.provenanceComplete) return;
    const inputs = this.activeTurnDeliveredInputs(active);
    const [input] = inputs;
    if (inputs.length === 1 && input?.sourceKind === 'user' && input.delivery === 'turn'
      && input.clientId === active.item.clientId && !input.mergedClientIds?.length && !input.retrySourceClientId) return input.clientId;
  }

  getActiveTurnDeliveredInputs(
    sessionId: string,
    opts?: { vendorTurnGeneration?: number; sessionInstanceId?: string },
  ): ActiveTurnDeliveredSnapshot | null {
    const state = this.states.get(sessionId);
    const active = state?.activeTurn;
    if (active && isActiveTurnDispatched(active)) {
      if (
        opts?.vendorTurnGeneration !== undefined
        && active.vendorTurnGeneration !== null
        && opts.vendorTurnGeneration !== active.vendorTurnGeneration
      ) {
        return null;
      }
      if (
        opts?.sessionInstanceId
        && active.dispatchedInstanceId
        && opts.sessionInstanceId !== active.dispatchedInstanceId
      ) {
        return null;
      }
      const inputs = this.activeTurnDeliveredInputs(active);
      return {
        sessionId,
        sessionInstanceId: active.dispatchedInstanceId ?? opts?.sessionInstanceId ?? null,
        vendorTurnGeneration: active.vendorTurnGeneration ?? opts?.vendorTurnGeneration ?? null,
        inputs,
        provenanceComplete: active.provenanceComplete ?? inputs.length > 0,
      };
    }
    const direct = this.readDirectDeliveredTurnInput(
      sessionId,
      opts?.vendorTurnGeneration,
      undefined,
      opts?.sessionInstanceId,
    );
    if (!direct) return null;
    return {
      sessionId,
      sessionInstanceId: direct.sessionInstanceId,
      vendorTurnGeneration: direct.generation,
      inputs: [direct.input],
      provenanceComplete: true,
    };
  }

  isActiveTaskCoordination(sessionId: string, vendorGeneration?: number): boolean {
    const active = this.states.get(sessionId)?.activeTurn;
    return !!active?.item?.botTaskCoordination
      && (vendorGeneration === undefined || active.vendorTurnGeneration === null
        || vendorGeneration === active.vendorTurnGeneration);
  }

  getAcceptedInputProvenance(sessionId: string): {
    clientId: string; autoResume?: boolean; retrySourceClientId?: string; authoredText?: string; originKind?: string; orcaSenderSessionId?: string; dispatcherSessionId?: string; delegatedRequest?: ForwardedRequestSource;
  } | null {
    const active = this.states.get(sessionId)?.activeTurn;
    const item = active?.item;
    if (!item || item.directSessionRecovery) return null;
    return { clientId: item.clientId, autoResume: item.autoResume,
      authoredText: typeof item.autoReviewUserText === 'string' ? item.autoReviewUserText : undefined,
      delegatedRequest: typeof item.autoReviewUserText === 'object' ? item.autoReviewUserText.request : undefined,
      originKind: item.origin?.kind,
      orcaSenderSessionId: item.origin?.kind === 'orca' ? item.origin.senderSessionId : undefined,
      dispatcherSessionId: dispatchReplyTargetOf(item),
      retrySourceClientId: item.retrySourceClientId ?? item.supersedesUserClientId };
  }

  getActiveOwnerInputDevice(sessionId: string, allowContinuation = false) {
    const item = this.states.get(sessionId)?.activeTurn?.item;
    return this.inputHasOwnerAuthor(item, allowContinuation) ? item?.sourceDevice : undefined;
  }

  getPhoneDiagnosticInputSource(sessionId: string) {
    if (this.states.get(sessionId)?.activeTurn?.item?.sharedTaskAuthor) return { kind: 'guest' as const };
    const device = this.getActiveOwnerInputDevice(sessionId);
    return device?.platform === 'mobile' ? { kind: 'mobile' as const, device } : null;
  }

  isActiveInputAccountScoped(sessionId: string): boolean {
    const item = this.states.get(sessionId)?.activeTurn?.item;
    return !!item
      && !item.sharedTaskAuthor
      && !item.directSessionRecovery
      && !item.feishuGuestScope
      && !item.peerInbox
      && !item.channelGuestInput
      && item.sourcePlugin?.relay?.sender?.isOwner !== false
      && !(item.sourcePlugin?.pluginId && readPeerSource(item.sourcePlugin.pluginId));
  }

  hasQueuedWorkerUserInput(sessionId: string): boolean {
    return isKnownOrcaWorkerSession(sessionId)
      && !!this.states.get(sessionId)?.pendingQueue.some(item => this.inputHasOwnerAuthor(item, false));
  }

  isActiveInputOwnerAuthored(sessionId: string, vendorGeneration?: number): boolean {
    const active = this.states.get(sessionId)?.activeTurn;
    if (vendorGeneration !== undefined && active?.vendorTurnGeneration != null
      && vendorGeneration !== active.vendorTurnGeneration) return false;
    return this.activeInputHasOwnerAuthor(sessionId, false);
  }

  isActiveInputOwnerContinuation(sessionId: string): boolean {
    const item = this.states.get(sessionId)?.activeTurn?.item;
    const relayed = !!item && !item.directSessionRecovery && !item.sourcePlugin && !item.sharedTaskAuthor
      && !item.feishuGuestScope && !item.peerInbox && !item.channelGuestInput
      && verifiedOwnerRequestText(item.autoReviewUserText) !== undefined;
    return relayed || this.activeInputHasOwnerAuthor(sessionId, true, true);
  }

  private activeInputHasOwnerAuthor(sessionId: string, allowContinuation: boolean, allowHostEnvelope = false): boolean {
    const item = this.states.get(sessionId)?.activeTurn?.item;
    return this.inputHasOwnerAuthor(item, allowContinuation, allowHostEnvelope);
  }

  ownsCompanionProviderGroupInput(
    sessionId: string,
    context: { kind: 'failure'; token: number; lease?: object | null } | { kind: 'before-send'; clientId?: string; scheduled?: boolean },
  ): boolean {
    const state = this.states.get(sessionId);
    if (!state || this.isExecutionPaused(sessionId)) return false;
    let item: AgentInputQueuedMessage | null | undefined;
    if (context.kind === 'failure') {
      const current = isUsageLimitCandidateCurrent(state, context.token)
        || (context.lease != null && this.isRecoveryLeaseCurrent(sessionId, context.lease));
      if (state.activeTurn || state.autoResumePending || !current) return false;
      const recovery = state.recovery;
      item = recovery?.kind === 'active-turn' ? recovery.item
        : recovery?.kind === 'queue-head' ? state.pendingQueue.find(queued => queued.clientId === recovery.clientId) : undefined;
    } else {
      if (context.scheduled || !context.clientId) return false;
      item = state.activeTurn?.item;
      if (item?.clientId !== context.clientId) return false;
    }
    return this.inputHasOwnerAuthor(item, true) || this.hasOwnerManualCompanionFailover(item);
  }

  private hasOwnerManualCompanionFailover(item: AgentInputQueuedMessage | null | undefined): boolean {
    return Boolean(item && !item.sharedTaskAuthor && this.ownerManualCompanionFailoverItems.has(item));
  }

  private revokeOwnerManualCompanionFailover(state: SessionInputState): void {
    if (state.activeTurn?.item) this.ownerManualCompanionFailoverItems.delete(state.activeTurn.item);
    if (state.recovery?.kind === 'active-turn') {
      this.ownerManualCompanionFailoverItems.delete(state.recovery.item);
    }
    for (const item of state.pendingQueue) {
      this.ownerManualCompanionFailoverItems.delete(item);
    }
  }

  scheduledQuotaOrigin(sessionId: string, clientId?: string): AgentInputQueuedMessage['origin'] {
    const state = this.states.get(sessionId);
    if (!state || this.isExecutionPaused(sessionId)) return undefined;
    let recovery = state.recovery;
    if (clientId) {
      if (state.activeTurn?.item?.clientId !== clientId) return undefined;
      const pending = this.pendingAutoResumeRecoveries.get(clientId);
      if (!pending) return this.scheduledQuotaRetryItems.has(state.activeTurn.item)
        ? this.quotaScheduleOrigins.get(state.activeTurn.item) : undefined;
      if (pending.stateRef !== state || pending.recoveryOwner === 'interrupted') return undefined;
      recovery = pending.recovery;
    } else if (!isUsageLimitCandidateCurrent(state) && !isNetworkRecoveryCandidateCurrent(state)) return undefined;
    const item = recovery?.kind === 'active-turn' ? recovery.item
      : recovery?.kind === 'queue-head' ? state.pendingQueue.find(item => item.clientId === recovery.clientId) : undefined;
    if (!item || item.sharedTaskAuthor) return undefined;
    const origin = item.origin ?? this.quotaScheduleOrigins.get(item);
    return origin?.kind === 'scheduler' && origin.runId ? origin : undefined;
  }

  private inputHasOwnerAuthor(item: AgentInputQueuedMessage | null | undefined, allowContinuation: boolean,
    allowHostEnvelope = false): boolean {
    const originKind = (item?.origin as { kind?: unknown } | undefined)?.kind;
    if (!item || item.directSessionRecovery || (originKind !== undefined && originKind !== 'desktop')) return false;
    if (item.sourcePlugin || item.sharedTaskAuthor || item.botTaskCoordination || item.feishuGuestScope || item.peerInbox || item.channelGuestInput) return false;
    const continuation = allowContinuation && !!item.retrySourceClientId;
    const hostEnvelope = allowHostEnvelope && item.agentOmitsTriggerPrefix === true
      && item.originalSyntheticTrigger === 'generic';
    if (item.clientId.startsWith('plugin-task:')) return false;
    if (item.originalSyntheticTrigger && !hostEnvelope
      && !(continuation && item.originalSyntheticTrigger === 'continue')) return false;
    if (item.autoResume && !continuation) return false;
    const text = item.autoReviewUserText;
    return typeof text === 'string' && !!text.trim() && !text.startsWith('[UI_ACTION_TRIGGER]');
  }

  getActiveInputClientIds(sessionId: string, vendorGeneration?: number): string[] {
    const active = this.states.get(sessionId)?.activeTurn;
    if (!active || (vendorGeneration !== undefined && active.vendorTurnGeneration !== null
      && vendorGeneration !== active.vendorTurnGeneration)) return [];
    const members = active.batchItems ?? (active.item ? [active.item] : []);
    return [...new Set([...(active.replyInputClientIds ?? []), ...members.flatMap(item =>
      [item.clientId, item.retrySourceClientId, item.supersedesUserClientId])].filter((id): id is string => !!id))];
  }

  isInputLive(sessionId: string, clientId: string): boolean {
    const state = this.states.get(sessionId);
    if (!state || !clientId) return false;
    const matches = (item: AgentInputQueuedMessage) => item.clientId === clientId
      || item.retrySourceClientId === clientId || item.supersedesUserClientId === clientId;
    if (this.getActiveInputClientIds(sessionId).includes(clientId)
      || state.pendingQueue.some(matches)
      || state.steeringQueueClientIds.includes(clientId)
      || this.isInFlightPeerSteer(sessionId, clientId)) return true;
    const recovery = state.recovery;
    return recovery?.kind === 'active-turn' && matches(recovery.item)
      && (state.autoResumePending !== null || isProviderGroupSwitchHoldLive(state)
        || (state.usageLimitWait?.recovery === recovery && state.usageLimitWait.resumeAt !== null)
        || (state.networkRecoveryWait?.recovery === recovery && state.networkRecoveryWait.expiresAt !== null));
  }

  accountSelectionReplay(sessionId: string, sendingClientId?: string): UserReplayTarget | undefined {
    const state = this.states.get(sessionId);
    if (sendingClientId === undefined) {
      const recovery = state?.recovery;
      if (state && recovery?.kind === 'queue-head') {
        const head = this.drainRowAtFront(sessionId, state, recovery.clientId);
        if (!head?.replayOf) return;
        return accountReplayTarget(this.selectDrainBatch(sessionId, state, head, item => this.isAutoBridgeDeferred(sessionId, item)), 'sending');
      }
      if (recovery?.kind !== 'active-turn') return;
      const head = recovery.item;
      const followers = this.persistedBatchFollowers.get(head)?.followers ?? [];
      return accountReplayTarget([head, ...followers], 'recovery');
    }
    const active = state?.activeTurn;
    const head = active?.item;
    if (!head || head.clientId !== sendingClientId) return;
    return accountReplayTarget(active?.batchItems ?? [head], 'sending');
  }

  getProjection(sessionId: string): AgentInputProjection {
    return this.toProjection(sessionId, this.states.get(sessionId) ?? this.initialStateFor(sessionId));
  }

  refreshProjection(sessionId: string): void {
    this.emitProjection(sessionId);
  }

  private emitProjection(sessionId: string, projection = this.getProjection(sessionId)): void {
    const state = this.states.get(sessionId);
    if (state) this.emittedTailRecoveries.set(state, tailRecoveryKey(projection.tailRecovery));
    this.deps.emitProjection(projection);
  }

  private hasPotentialTailError(state: SessionInputState): boolean {
    if (state.error !== null || state.detachedSteerPersistenceError !== null) return true;
    const head = this.queueDispatchHead(state) ?? state.pendingQueue[0];
    return state.queuePausedByRestore && !state.recovery && Boolean(head && this.queuedRemoteCompatRefusals.has(head));
  }

  private republishTailRecoveryIfChanged(sessionId: string, state: SessionInputState): void {
    if (this.states.get(sessionId) !== state) return;
    const previous = this.emittedTailRecoveries.get(state) ?? '';
    if (!previous && !this.hasPotentialTailError(state)) return;
    const projection = this.getProjection(sessionId);
    if (tailRecoveryKey(projection.tailRecovery) !== previous) this.emitProjection(sessionId, projection);
  }

  retryQueueSnapshotPersistence(sessionId: string): void {
    this.maybePersistQueueSnapshot(sessionId);
  }

  getQueueControlSnapshot(
    sessionId: string,
  ): Pick<AgentInputProjection, 'pendingQueue' | 'steeringQueueClientIds'> {
    const state = this.getState(sessionId);
    return {
      pendingQueue: [...state.pendingQueue],
      steeringQueueClientIds: [...state.steeringQueueClientIds],
    };
  }

  private collectPeerItemClientIds(
    item: AgentInputQueuedMessage | null | undefined,
    out: Set<string>,
  ): void {
    if (!item || !isOrcaPeerDeliveryItem(item)) return;
    out.add(item.clientId);
    const msgId = item.orcaPeerDelivery?.teamMessageId;
    if (typeof msgId === 'string' && msgId) out.add(msgId);
    if (Array.isArray(item.mergedDeliveryClientIds)) {
      for (const id of item.mergedDeliveryClientIds) {
        if (typeof id === 'string' && id) out.add(id);
      }
    }
  }

  isInFlightPeerSteer(sessionId: string, clientId: string): boolean {
    return (this.inFlightPeerSteerClientIds.get(sessionId)?.get(clientId) ?? 0) > 0;
  }

  private hasInFlightPeerSteer(sessionId: string): boolean {
    const counts = this.inFlightPeerSteerClientIds.get(sessionId);
    return counts !== undefined && counts.size > 0;
  }

  private markInFlightPeerSteer(sessionId: string, item: AgentInputQueuedMessage): void {
    if (!isOrcaPeerDeliveryItem(item)) return;
    const ids = new Set<string>();
    this.collectPeerItemClientIds(item, ids);
    let counts = this.inFlightPeerSteerClientIds.get(sessionId);
    if (!counts) {
      counts = new Map<string, number>();
      this.inFlightPeerSteerClientIds.set(sessionId, counts);
    }
    for (const id of ids) {
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
  }

  private clearInFlightPeerSteer(sessionId: string, item: AgentInputQueuedMessage): void {
    if (!isOrcaPeerDeliveryItem(item)) return;
    const counts = this.inFlightPeerSteerClientIds.get(sessionId);
    if (!counts) return;
    const ids = new Set<string>();
    this.collectPeerItemClientIds(item, ids);
    for (const id of ids) {
      const next = (counts.get(id) ?? 0) - 1;
      if (next <= 0) counts.delete(id);
      else counts.set(id, next);
    }
    if (counts.size === 0) this.inFlightPeerSteerClientIds.delete(sessionId);
  }

  private getRetryableActiveTurnRecoveryItems(state: SessionInputState | undefined): AgentInputQueuedMessage[] {
    if (!state) return [];
    const recovery = state.recovery;
    if (recovery?.kind !== 'active-turn') return [];
    if (!this.undispatchedActiveTurnRecoveries.has(recovery)) return [];
    if (this.deliveryUncertainRecoveries.has(recovery)) return [];
    const batch = this.persistedBatchFollowers.get(recovery.item);
    return batch?.followers.length ? [recovery.item, ...batch.followers] : [recovery.item];
  }

  getRetryablePeerDeliverySurvivorId(sessionId: string, messageId: string): string | null {
    if (!messageId) return null;
    const state = this.states.get(sessionId);
    for (const item of this.getRetryableActiveTurnRecoveryItems(state)) {
      const ids = new Set<string>();
      this.collectPeerItemClientIds(item, ids);
      if (ids.has(messageId)) {
        return item.orcaPeerDelivery?.teamMessageId ?? item.clientId;
      }
    }
    return null;
  }

  hasRetryablePeerDelivery(sessionId: string, messageId: string): boolean {
    return this.getRetryablePeerDeliverySurvivorId(sessionId, messageId) !== null;
  }

  private isIsolatableUncertainItem(item: AgentInputQueuedMessage | null | undefined): boolean {
    return isOrcaPeerDeliveryItem(item) || resolveOrcaPeerHostNoticeClientId(item) !== null;
  }

  private reportsUnknownOutcome(items: readonly AgentInputQueuedMessage[]): boolean {
    const [item] = items;
    return items.length === 1 && item !== undefined
      && !isAutomaticInputOriginKind(item.origin?.kind)
      && !isUiContinuationItem(item)
      && !this.isIsolatableUncertainItem(item)
      && (item.autoResume !== true || isAutomaticInputReplay(item));
  }

  private hasUnknownOutcome(state: SessionInputState): boolean {
    return state.recovery !== null && this.unknownOutcomeRecoveries.has(state.recovery);
  }

  private isLostTurnError(
    sessionId: string,
    state: SessionInputState,
    meta?: { sessionTurnGeneration?: number; sessionInstanceId?: string },
  ): boolean {
    const lost = state.recovery && this.unknownOutcomeRecoveries.get(state.recovery);
    const generation = meta?.sessionTurnGeneration;
    if (typeof lost?.vendorTurnGeneration !== 'number' || generation === undefined) return true;
    if (meta?.sessionInstanceId && lost.reservedInstanceId && meta.sessionInstanceId !== lost.reservedInstanceId) return false;
    const generationReused = lost.sendRejected === true
      && this.deps.getTurnGeneration?.(sessionId) === lost.vendorTurnGeneration;
    return generation < lost.vendorTurnGeneration || (generation === lost.vendorTurnGeneration && !generationReused);
  }

  private holdUnknownOutcome(state: SessionInputState, item: AgentInputQueuedMessage, lost: ActiveTurn | null): void {
    this.setActiveTurnRecovery(state, item, { persistedFailure: true });
    state.errorReason = TURN_OUTCOME_UNKNOWN_REASON;
    this.clearCredentialSwitchWait(state);
    this.tailFailureEpochs.set(state, (this.tailFailureEpochs.get(state) ?? 0) + 1);
    if (!state.recovery) return;
    this.deliveryUncertainRecoveries.add(state.recovery);
    this.unknownOutcomeRecoveries.set(state.recovery, lost);
  }

  private collectIsolatableUncertainClientIds(
    item: AgentInputQueuedMessage | null | undefined,
    out: Set<string>,
  ): void {
    this.collectPeerItemClientIds(item, out);
    if (!item) return;
    const reviewClientId = resolveOrcaPeerHostNoticeClientId(item);
    if (reviewClientId) {
      out.add(item.clientId);
      out.add(reviewClientId);
    }
  }

  private async finishSteerRetraction(sessionId: string, item: AgentInputQueuedMessage): Promise<void> {
    const onlySteerUuid = item.orcaPeerDelivery?.reclaimedSteerUuid;
    if (!item.orcaPeerDelivery?.reclaimedUnconsumedSteer || !onlySteerUuid) return;
    await this.deps.rewindPersistedUserMessageAfterClear?.(sessionId, item.clientId, {
      discard: true,
      keepSessionMediaRefs: true,
      onlySteerUuid,
    });
  }

  private isUncertainPeerDeliveryRecovery(
    state: SessionInputState,
    recovery: NonNullable<AgentInputRecovery>,
  ): boolean {
    if (recovery.kind === 'active-turn') {
      if (!this.deliveryUncertainRecoveries.has(recovery)) return false;
      const batch = this.persistedBatchFollowers.get(recovery.item);
      const items = batch?.followers.length ? [recovery.item, ...batch.followers] : [recovery.item];
      return items.some((item) => this.isIsolatableUncertainItem(item));
    }
    const head = state.pendingQueue.find((queued) => queued.clientId === recovery.clientId);
    if (!head) return false;
    if (isUncertainIsolatedQueueItem(head)) return true;
    return this.deliveryUncertainRecoveries.has(recovery) && this.isIsolatableUncertainItem(head);
  }

  hasUncertainPeerDeliveryRecovery(sessionId: string, messageId: string): boolean {
    if (!messageId) return false;
    const state = this.states.get(sessionId);
    if (state?.isolatedUncertainPeerClientIds.has(messageId)) return true;
    const recovery = state?.recovery;
    if (!recovery || !this.deliveryUncertainRecoveries.has(recovery)) return false;
    if (recovery.kind === 'active-turn') {
      const batch = this.persistedBatchFollowers.get(recovery.item);
      const items = batch?.followers.length ? [recovery.item, ...batch.followers] : [recovery.item];
      for (const item of items) {
        const ids = new Set<string>();
        this.collectIsolatableUncertainClientIds(item, ids);
        if (ids.has(messageId)) return true;
      }
      return false;
    }
    const head = state.pendingQueue.find((queued) => queued.clientId === recovery.clientId);
    if (!head) return false;
    const ids = new Set<string>();
    this.collectIsolatableUncertainClientIds(head, ids);
    return ids.has(messageId);
  }

  getInFlightPeerDeliveryClientIds(sessionId: string): string[] {
    const state = this.states.get(sessionId);
    const ids = new Set<string>();
    const steerCounts = this.inFlightPeerSteerClientIds.get(sessionId);
    if (steerCounts) {
      for (const id of steerCounts.keys()) ids.add(id);
    }
    if (state) {
      for (const id of state.isolatedUncertainPeerClientIds) ids.add(id);
      if (state.activeTurn?.sendStarted) {
        for (const member of state.activeTurn.batchItems ?? (state.activeTurn.item ? [state.activeTurn.item] : [])) {
          this.collectPeerItemClientIds(member, ids);
        }
      }
      for (const item of state.directSteeringItems) {
        this.collectPeerItemClientIds(item, ids);
      }
      for (const item of state.pendingQueue) {
        if (isUncertainIsolatedQueueItem(item) || state.steeringQueueClientIds.includes(item.clientId)) {
          this.collectIsolatableUncertainClientIds(item, ids);
        }
      }
    }
    return [...ids];
  }

  getPlainQueuedPeerDeliveryClientIds(sessionId: string): string[] | null {
    if (!this.restoredQueueSessions.has(sessionId)) return null;
    const state = this.states.get(sessionId);
    if (!state) return [];
    const inFlight = new Set(this.getInFlightPeerDeliveryClientIds(sessionId));
    const ids = new Set<string>();
    const addIfPlain = (item: AgentInputQueuedMessage | null | undefined): void => {
      if (!item || !isOrcaPeerDeliveryItem(item)) return;
      if (isUncertainPeerDeliveryItem(item)) return;
      if (this.orcaBatchDispatch.get(item) === 'unconfirmed' || this.restoredUnconfirmedBatch.has(item)) return;
      if (this.acceptedHistoryReplays.has(item)) return;
      if (inFlight.has(item.clientId) || state.steeringQueueClientIds.includes(item.clientId)) return;
      this.collectPeerItemClientIds(item, ids);
    };
    if (state.activeTurn && !state.activeTurn.sendStarted && !state.activeTurn.persisted) {
      for (const member of state.activeTurn.batchItems ?? (state.activeTurn.item ? [state.activeTurn.item] : [])) {
        addIfPlain(member);
      }
    }
    for (const item of state.pendingQueue) addIfPlain(item);
    for (const entry of state.unsentInputs.values()) addIfPlain(entry.item);
    return [...ids];
  }

  getQueueInspection(sessionId: string): SessionQueueInspectionEntry[] {
    const state = this.getState(sessionId);
    return this.projectQueueInspection(state);
  }

  getOrcaQueueInspectionSources(sessionId: string): ReadonlyMap<string, 'lead' | 'peer' | 'worker'> {
    const state = this.getState(sessionId);
    const sources = new Map<string, 'lead' | 'peer' | 'worker'>();
    const record = (item: AgentInputQueuedMessage | null | undefined): void => {
      if (!item || sources.has(item.clientId) || item.origin?.kind !== 'orca') return;
      const sourceKind = classifyDeliveredTurnInputSource(item);
      sources.set(
        item.clientId,
        sourceKind === 'orca-peer' ? 'peer' : sourceKind === 'orca-worker-report' ? 'worker' : 'lead',
      );
    };
    if (state.activeTurn?.item && !isActiveTurnDispatched(state.activeTurn)) {
      record(state.activeTurn.item);
      for (const item of state.activeTurn.batchItems?.slice(1) ?? []) record(item);
    }
    for (const item of state.directSteeringItems) record(item);
    for (const item of state.pendingQueue) record(item);
    return sources;
  }

  private observeIdleHead(sessionId: string, state: SessionInputState) {
    const previous = this.idleHeads.get(state);
    const head = this.drainQueueHead(sessionId, state);
    const gate = head && this.explainDrainBlockGate(sessionId, state, undefined, head);
    const eligible = head && (gate === null || gate === 'credential-switch-gate' || gate === 'recovery-pending'
      || gate === 'bot-capability-refresh' || gate === 'bot-route-busy')
      && !head.held && !head.silent && !head.botTaskCoordination && !head.sharedTaskAuthor
      && sanitizeSourceMessageClientId(head.clientId) === head.clientId && !isHiddenPendingQueueClientId(head.clientId)
      && !state.queuePaused && !state.queueInteractionLocks.length
      && !state.directSteeringItems.length && !state.pendingCompacts.length && !this.isQueueItemEditLocked(state, head.clientId)
      && (!state.recovery || (state.recovery.kind === 'queue-head' && state.recovery.clientId === head.clientId))
      && !this.isQueueHeadWaitingRecovery(state) && !this.isDispatchBoundaryBusy(sessionId, state)
      && !this.isSharedReconnectPending(sessionId);
    if (eligible && previous && previous.head.clientId === head.clientId) {
      previous.head = head;
      return previous;
    }
    if (previous?.timer) clearTimeout(previous.timer);
    this.idleHeads.delete(state);
    if (!eligible) return;
    const watch = { head, since: Date.now() };
    this.idleHeads.set(state, watch);
    return watch;
  }

  getQueueStall(sessionId: string) {
    const state = this.states.get(sessionId);
    if (!state) return;
    const watch = this.observeIdleHead(sessionId, state);
    if (!watch || Date.now() - watch.since < AgentInputCoordinator.IDLE_HEAD_MS) return;
    const queuedMessageId = watch.head.clientId;
    if (!state.recovery) return { queuedMessageId, reason: 'dispatch_blocked' } as const;
    const reason = this.undispatchedQueueHeadRecoveries.has(state.recovery) ? 'retry_required' : 'delivery_unknown';
    return { queuedMessageId, reason } as const;
  }

  private watchBlockedDispatch(sessionId: string, state: SessionInputState): void {
    this.observeIdleHead(sessionId, state);
    const watch = this.idleHeads.get(state);
    if (!watch || watch.timer || state.recovery || !this.freshSessionInputs.has(watch.head)) return;
    watch.timer = setTimeout(() => {
      if (this.states.get(sessionId) !== state || this.observeIdleHead(sessionId, state) !== watch
        || !this.freshSessionInputs.has(watch.head) || this.deps.mayStartQueuedDispatch?.(sessionId) === false
        || this.getDrainableHead(sessionId, state) !== watch.head) return;
      void this.drain(sessionId, 'idle-head-recheck');
    }, AgentInputCoordinator.IDLE_HEAD_MS);
    watch.timer.unref?.();
  }

  getVisibleQueueBlock(sessionId: string) {
    const state = this.states.get(sessionId);
    const head = state?.recovery?.kind === 'queue-head'
      ? this.drainRowAtFront(sessionId, state, state.recovery.clientId) : undefined;
    if (!state || !head || state.queuePaused || state.queueInteractionLocks.length
      || head.held || head.silent || head.botTaskCoordination || head.sharedTaskAuthor) return;
    return visibleSessionQueueBlock(this.getQueueBlock(sessionId));
  }

  getQueueBlock(sessionId: string) {
    const state = this.states.get(sessionId);
    if (state?.recovery?.kind !== 'queue-head' || this.isDispatchBoundaryBusy(sessionId, state)) return;
    const head = this.drainRowAtFront(sessionId, state, state.recovery.clientId);
    if (!head) return;
    if (state.error?.startsWith('WORKDIR_MISSING: ')) {
      return { code: 'WORKDIR_MISSING', queuedMessageId: head.clientId, nextAction: 'retry',
        message: 'Restore the working directory, then retry the queued message.' };
    }
    if (head.origin?.kind === 'session' && state.error === '[NOT_FOUND] Session does not exist') {
      return { code: 'NOT_FOUND', queuedMessageId: head.clientId, nextAction: 'list_session_queue',
        message: 'Check the target queue and history for this message ID. Retry only if the session is available, the same ID is still the failed head, and delivery is confirmed absent.' };
    }
    if (!state.error || this.isQueueHeadWaitingRecovery(state)) return;
    if (state.error.startsWith('[MODEL_SELECTION_UNAVAILABLE]') && this.undispatchedQueueHeadRecoveries.has(state.recovery)) {
      return { code: 'STARTUP_FAILED', queuedMessageId: head.clientId, nextAction: 'list_session_queue',
        message: 'Model selection failed before dispatch. Select an available model, verify the same message is still first in the queue, then retry. Resume alone will not retry it.' };
    }
    if (state.error.startsWith('CHANNEL_REPLY_SOURCE_UNAVAILABLE:') && this.undispatchedQueueHeadRecoveries.has(state.recovery)) {
      return { code: 'STARTUP_FAILED', queuedMessageId: head.clientId, nextAction: 'list_session_queue',
        message: 'The original channel reply destination could not be verified before dispatch. Restore the channel connection or withdraw the blocked message, then retry.' };
    }
    if (/^(?:LAZY_CREATE_FAILED|REHYDRATE_FAILED|SEND_FAILED): /.test(state.error)) {
      return { code: 'STARTUP_FAILED', queuedMessageId: head.clientId, nextAction: 'list_session_queue',
        message: 'Check the session route and queue head, then retry or withdraw the blocked message.' };
    }
  }

  private isQueueHeadWaitingRecovery(state: SessionInputState): boolean {
    return (state.recovery !== null && this.queueHeadWaits.has(state.recovery))
      || Boolean(state.autoResumePending)
      || isUsageLimitCandidateCurrent(state)
      || isNetworkRecoveryCandidateCurrent(state);
  }

  getQueuePausedIfRestored(sessionId: string): boolean | undefined {
    const state = this.isQueueRestored(sessionId) ? this.states.get(sessionId) : undefined;
    return state ? state.queuePaused || state.queueInteractionLocks.includes('execution-pause') : undefined;
  }

  getQueueInspectionIfRestored(
    sessionId: string,
  ): SessionQueueInspectionEntry[] | null | undefined {
    if (!this.isQueueRestored(sessionId)) {
      if (this.states.has(sessionId)) {
        return undefined;
      }
      return null;
    }
    const state = this.states.get(sessionId);
    return state ? this.projectQueueInspection(state) : [];
  }

  getGeneration(sessionId: string): number {
    return this.getState(sessionId).generation;
  }

  getInputAbortSignal(sessionId: string, generation = this.getGeneration(sessionId)): AbortSignal {
    if (!this.isGenerationCurrent(sessionId, generation)) {
      const stale = new AbortController();
      stale.abort();
      return stale.signal;
    }
    const current = this.inputBoundaryAbortControllers.get(sessionId);
    if (current && current.generation === generation && !current.controller.signal.aborted) {
      return current.controller.signal;
    }
    const controller = new AbortController();
    this.inputBoundaryAbortControllers.set(sessionId, { generation, controller });
    return controller.signal;
  }

  private abortInputBoundary(sessionId: string): void {
    const current = this.inputBoundaryAbortControllers.get(sessionId);
    if (!current) return;
    current.controller.abort();
    this.inputBoundaryAbortControllers.delete(sessionId);
  }

  isGenerationCurrent(sessionId: string, generation: number): boolean {
    return (this.inputBoundary(sessionId)?.generation ?? 0) === generation;
  }

  getClearBoundaryMs(sessionId: string): number | null {
    return this.inputBoundary(sessionId)?.clearBoundaryMs ?? null;
  }

  observeClearBoundary(sessionId: string, clearedAt: unknown): void {
    const boundary = normalizeAgentInputClearBoundaryMs(clearedAt);
    if (typeof boundary !== 'number') return;
    const state = this.getState(sessionId);
    if (state.clearBoundaryMs === null || boundary > state.clearBoundaryMs) {
      state.clearBoundaryMs = boundary;
    }
  }

  ensureQueueRestored(sessionId: string): Promise<void> {
    if (this.restoredQueueSessions.has(sessionId)) return Promise.resolve();
    if (!this.deps.loadQueueSnapshot) {
      this.restoredQueueSessions.add(sessionId);
      this.deps.onQueueRestored?.(sessionId);
      return Promise.resolve();
    }
    this.restoreAttempted.add(sessionId);
    const existing = this.queueRestorePromises.get(sessionId);
    if (existing) return existing;
    const promise = this.restoreQueueSnapshot(sessionId).then(() => {
      if (this.restoredQueueSessions.has(sessionId)) {
        this.deps.onQueueRestored?.(sessionId);
      }
    }).finally(() => {
      this.queueRestorePromises.delete(sessionId);
    });
    this.queueRestorePromises.set(sessionId, promise);
    return promise;
  }

  async reloadCommittedQueue(
    sessionId: string,
    assertWriter: () => void,
    adoptWriter: (snapshot: AgentInputQueuedMessage[] | AgentInputQueueSnapshotState) => void,
  ): Promise<void> {
    if (!this.deps.loadQueueSnapshot) throw new Error('Committed queue snapshot unavailable');
    const previous = this.getState(sessionId);
    const generation = previous.generation;
    const check = () => {
      assertWriter();
      if (this.getState(sessionId) !== previous || previous.generation !== generation || !this.isExecutionPaused(sessionId) ||
          this.isDispatchBoundaryBusy(sessionId, previous)) throw new Error('Cannot replace an active queue');
    };
    check();
    await this.restoreQueueSnapshot(sessionId, { check, adoptWriter });
  }

  private async restoreQueueSnapshot(sessionId: string, replacement?: {
    check(): void; adoptWriter(snapshot: AgentInputQueuedMessage[] | AgentInputQueueSnapshotState): void;
  }): Promise<void> {
    const preState = this.getState(sessionId);
    const preGeneration = preState.generation;
    if (this.deps.loadClearBoundary) {
      try {
        const clearedAt = await this.deps.loadClearBoundary(sessionId);
        replacement?.check();
        this.observeClearBoundary(sessionId, clearedAt);
      } catch (err) {
        log.warn('load queue clear boundary failed; will retry on next entry', {
          sessionId,
          error: errorMessage(err),
        });
        throw err;
      }
    }
    let loadedSnapshot: AgentInputQueuedMessage[] | AgentInputQueueSnapshotState;
    let items: SnapshotQueueItem[];
    let savedOrcaReportsStopped = false;
    let savedQueuePausedByUser = false;
    try {
      loadedSnapshot = await this.deps.loadQueueSnapshot!(sessionId);
      savedOrcaReportsStopped = !Array.isArray(loadedSnapshot) && loadedSnapshot.orcaReportsStopped;
      savedQueuePausedByUser = !Array.isArray(loadedSnapshot) && loadedSnapshot.queuePausedByUser === true;
      items = (Array.isArray(loadedSnapshot) ? loadedSnapshot : loadedSnapshot.items)
        .map(sanitizeQueuedMessageForPersistence)
        .map(normalizeRestoredSyntheticTrigger)
        .map(restoreTrustedDesktopQueuedOrigin)
        .map(item => isKeyedScriptDelivery(item) ? { ...item, durableDelivery: true as const } : item);
    } catch (err) {
      log.warn('load queue snapshot failed; will retry on next entry', {
        sessionId,
        error: errorMessage(err),
      });
      throw err;
    }
    replacement?.check();
    const state = replacement
      ? createInitialInputState(preGeneration + 1, preState.clearBoundaryMs, preState.fencedStaleTerminal, preState.settledStop)
      : preState;
    if (this.getState(sessionId) !== preState || preState.generation !== preGeneration) {
      this.restoredQueueSessions.add(sessionId);
      this.queueRestorePromises.delete(sessionId);
      this.maybePersistQueueSnapshot(sessionId);
      return;
    }
    const existingIds = new Set(state.pendingQueue.map((q) => q.clientId));
    for (const id of state.unsentInputs.keys()) existingIds.add(id);
    state.orcaReportsStopped ??= savedOrcaReportsStopped;
    for (const item of state.activeTurn?.batchItems ?? (state.activeTurn?.item ? [state.activeTurn.item] : [])) existingIds.add(item.clientId);
    if (this.deps.getPersistedClientIds && items.length > 0) {
      try {
        for (const item of items) {
          await this.finishSteerRetraction(sessionId, item);
        }
        const persisted = await this.deps.getPersistedClientIds(
          sessionId,
          items.map((i) => i.clientId),
          new Set(items.filter(i => i.origin?.kind === 'orca'
            && (i.orcaBatchDispatch === 'preparing' || i.orcaBatchDispatch === 'unconfirmed')).map(i => i.clientId)),
        );
        replacement?.check();
        const currentState = this.getState(sessionId);
        if (currentState !== preState || currentState.generation !== preGeneration) {
          this.restoredQueueSessions.add(sessionId);
          this.queueRestorePromises.delete(sessionId);
          for (const item of items) {
            this.discardQueuedMessage(sessionId, item,
              (item as SnapshotQueueItem).unsentGeneration ? { sealDelivery: true } : undefined);
          }
          this.maybePersistQueueSnapshot(sessionId);
          return;
        }
        for (const cid of persisted) existingIds.add(cid);
      } catch (err) {
        log.warn('getPersistedClientIds failed during restore; will retry on next entry', {
          sessionId,
          error: errorMessage(err),
        });
        throw err;
      }
    }
    const resumableReports = new Set<string>();
    if (this.deps.canRestoreOrcaReport) {
      for (const item of items) {
        if (item.orcaReportDelivery && !item.orcaReportDelivery.recoveryBlocked
          && item.origin?.kind === 'orca' && !existingIds.has(item.clientId)
          && await this.deps.canRestoreOrcaReport(sessionId, item)) resumableReports.add(item.clientId);
      }
      replacement?.check();
      if (this.getState(sessionId) !== preState || preState.generation !== preGeneration) return;
    }
    const clearBoundaryMs = state.clearBoundaryMs;
    const staleClearItems: AgentInputQueuedMessage[] = [];
    const boundaryFilteredItems = items.filter((item) => {
      if (clearBoundaryMs === null) return true;
      const acceptedAtMs = item.hostAcceptedAtMs;
      if (
        typeof acceptedAtMs !== 'number' ||
        !Number.isFinite(acceptedAtMs) ||
        acceptedAtMs <= clearBoundaryMs
      ) {
        staleClearItems.push(item);
        return false;
      }
      return true;
    });
    const staleLegacyItems: AgentInputQueuedMessage[] = [];
    const restorable = boundaryFilteredItems.filter((item) => {
      if (existingIds.has(item.clientId)) return false;
      if (isUnrestorableLegacyBotQueueClientId(item.clientId) || isRemoteExecBackgroundWakeupClientId(item.clientId)) {
        staleLegacyItems.push(item);
        return false;
      }
      return true;
    });
    const staleSchedulerItems = restorable.filter(isSchedulerManagedInput);
    const staleGroupItems = restorable.filter((item) => isBotGroupClientId(item.clientId));
    const staleAppItems = restorable.filter((item) =>
      !isSchedulerManagedInput(item) && !isBotGroupClientId(item.clientId) && isUnrestorableMcpAppMessage(item));
    const restored = restorable.filter((item) =>
      !isSchedulerManagedInput(item) && !isBotGroupClientId(item.clientId) && !isUnrestorableMcpAppMessage(item));
    const restoredTaskActionGuards = new Map<SnapshotQueueItem, TaskActionDeliveryGuard>();
    if (this.deps.restoreLocalTaskActionGuard) {
      try {
        for (const entry of restored as SnapshotQueueItem[]) {
          if (entry.unsentGeneration) continue;
          const localTaskActionAuth = restoreLocalTaskActionAuth(sessionId, entry, entry.localTaskActionAuth);
          if (localTaskActionAuth) {
            const restoredGuard = this.deps.restoreLocalTaskActionGuard(
              sessionId,
              entry,
              localTaskActionAuth,
              loadedSnapshot,
            );
            if (restoredGuard) restoredTaskActionGuards.set(entry, restoredGuard);
          }
        }
      } catch (err) {
        log.warn('restoreLocalTaskActionGuard failed during restore; will retry on next entry', {
          sessionId,
          error: errorMessage(err),
        });
        throw err;
      }
    }
    if (replacement) {
      replacement.check();
      if (state.clearBoundaryMs !== preState.clearBoundaryMs) throw new Error('Queue clear boundary changed during recovery');
      this.cancelScheduledDrain(preState);
      this.clearAbortReconcileRetry(preState);
      this.clearSessionRunningRetry(preState);
      this.clearCredentialSwitchWait(preState);
      this.cancelRemoteStartupLease(preState, { clearProjection: true });
      this.abortInputBoundary(sessionId);
      this.abortSteerTransactions(sessionId);
      state.executionPausedByOwner = true;
      state.executionPauseWriteHolders = preState.executionPauseWriteHolders;
      state.queueInteractionLocks = preState.queueInteractionLocks.filter(lock => lock !== 'pending-queue-panel');
      state.interactionLocksPreservedOnStop = preState.interactionLocksPreservedOnStop.filter(lock => state.queueInteractionLocks.includes(lock));
      replacement.check();
      replacement.adoptWriter(loadedSnapshot);
      this.states.set(sessionId, state);
    }
    if (staleClearItems.length > 0) {
      for (const item of staleClearItems) {
        this.discardQueuedMessage(sessionId, item,
          (item as SnapshotQueueItem).unsentGeneration ? { sealDelivery: true } : undefined);
      }
      log.info('dropped pre-clear queue item(s) from crash snapshot', {
        sessionId,
        boundaryMs: clearBoundaryMs,
        dropped: staleClearItems.length,
      });
    }
    if (staleClearItems.length === 0) {
      this.lastQueueSnapshotJson.set(sessionId, JSON.stringify([items, savedOrcaReportsStopped, savedQueuePausedByUser]));
    } else {
      this.lastQueueSnapshotJson.delete(sessionId);
    }
    for (const item of staleLegacyItems) {
      this.discardQueuedMessage(sessionId, item);
    }
    const restoredQueue: AgentInputQueuedMessage[] = [];
    let interruptedHead: string | undefined;
    let hasRestoredUnsent = false;
    for (const entry of restored as SnapshotQueueItem[]) {
      const { unsentGeneration: generation, ownedAttachmentReceipts, dispatchRefusal, acceptedReplay, codexAccountReadRetry, orcaBatchDispatch, pendingEdit, localTaskActionAuth, startupDispatchPending, ...item } = entry;
      if (ownedAttachmentReceipts?.length) this.deps.restoreQueueAttachments?.(sessionId, item.clientId, ownedAttachmentReceipts);
      if (generation) {
        hasRestoredUnsent = true;
        if (codexAccountReadRetry) this.rememberUnverifiedCodexAccountReadRetry(item);
        this.keepUnsentInput(sessionId, state, { generation, item });
      } else {
        if (startupDispatchPending === true) interruptedHead = item.clientId;
        const queued = pendingEdit || ownedAttachmentReceipts || acceptedReplay || codexAccountReadRetry || orcaBatchDispatch || localTaskActionAuth
          || Object.hasOwn(entry, 'startupDispatchPending') || Object.hasOwn(entry, 'dispatchRefusal') ? item : entry;
        const restoredGuard = restoredTaskActionGuards.get(entry);
        if (restoredGuard) bindTaskActionInput(sessionId, queued, restoredGuard);
        if (dispatchRefusal === REMOTE_COMPAT_QUEUE_REFUSAL) this.queuedRemoteCompatRefusals.add(queued);
        if (acceptedReplay) this.acceptedHistoryReplays.add(queued);
        if (codexAccountReadRetry) this.rememberUnverifiedCodexAccountReadRetry(queued);
        if (queued.origin?.kind === 'orca' && (orcaBatchDispatch === 'preparing' || orcaBatchDispatch === 'unconfirmed')) {
          this.orcaBatchDispatch.set(queued, orcaBatchDispatch);
          if (orcaBatchDispatch === 'unconfirmed') this.restoredUnconfirmedBatch.add(queued);
        }
        if (pendingEdit) state.pendingEdits.set(queued.clientId, { snapshot: pendingEdit, restored: true });
        restoredQueue.push(queued);
      }
    }
    if (this.deps.verifyRestoredPeerQueueItems) {
      const peerItems = restoredQueue.filter(
        (entry) =>
          isOrcaPeerDeliveryItem(entry)
          && !isUncertainPeerDeliveryItem(entry)
          && !this.orcaBatchDispatch.has(entry),
      );
      if (peerItems.length > 0) {
        const verdicts = await this.deps.verifyRestoredPeerQueueItems(sessionId, peerItems).catch(() => null);
        if (verdicts) {
          let modified = false;
          for (let i = restoredQueue.length - 1; i >= 0; i -= 1) {
            const entry = restoredQueue[i]!;
            if (!isOrcaPeerDeliveryItem(entry) || isUncertainPeerDeliveryItem(entry) || this.orcaBatchDispatch.has(entry)) {
              continue;
            }
            const verdict = verdicts.get(entry.clientId);
            if (!verdict) continue;
            if (verdict.action === 'keep') {
              if (verdict.uncertain) {
                entry.orcaPeerDelivery = {
                  ...(entry.orcaPeerDelivery ?? {}),
                  peerRole: 'peer',
                  deliveryState: 'uncertain',
                };
                modified = true;
              }
              continue;
            }
            if (verdict.action === 'discard') {
              restoredQueue.splice(i, 1);
              this.discardQueuedMessage(sessionId, entry);
              modified = true;
            } else if (
              verdict.action === 'allow'
              && verdict.updatedText !== undefined
              && verdict.updatedText !== (entry.origin?.kind === 'orca' ? entry.origin.displayText : undefined)
            ) {
              Object.assign(entry, rebuildQueuedOrcaPeerMessage(entry, verdict.updatedText));
              modified = true;
            }
          }
          if (modified) this.lastQueueSnapshotJson.delete(sessionId);
        }
      }
    }
    if (hasRestoredUnsent) recordUnsentInputDiagnostic('restore', 'snapshot');
    for (const entry of boundaryFilteredItems) {
      if (entry.unsentGeneration || !entry.codexAccountReadRetry) continue;
      const existing = state.pendingQueue.find(queued => queued.clientId === entry.clientId);
      if (existing) this.rememberUnverifiedCodexAccountReadRetry(existing);
    }
    const appliedSavedQueuePause = savedQueuePausedByUser && (!state.queuePaused || state.queuePausedByRestore)
      && (restoredQueue.length > 0 || boundaryFilteredItems.some(item =>
        !item.unsentGeneration && state.pendingQueue.some(queued => queued.clientId === item.clientId)));
    if (appliedSavedQueuePause) {
      state.queuePaused = true;
      state.queuePausedByRestore = false;
    }
    this.restoredQueueSessions.add(sessionId);
    if (state.queuedRoute) {
      for (const item of restoredQueue) {
        this.queuedRemoteCompatRefusals.delete(item);
        rebaseQueuedItemRoute(item, state.queuedRoute);
      }
    }
    for (const item of staleAppItems) {
      this.discardQueuedMessage(sessionId, item);
    }
    for (const item of staleGroupItems) {
      if (!isSchedulerManagedInput(item)) this.discardQueuedMessage(sessionId, item);
    }
    if (staleSchedulerItems.length > 0) {
      for (const item of staleSchedulerItems) {
        this.discardQueuedMessage(sessionId, item);
      }
      log.info('dropped stale scheduler heartbeat item(s) from crash snapshot', {
        sessionId,
        dropped: staleSchedulerItems.length,
      });
    }
    if (restoredQueue.length === 0) {
      this.queueRestorePromises.delete(sessionId);
      if (state.orcaReportsStopped === true && state.queuePaused
        && state.pendingQueue.length === 0 && state.pendingCompacts.length === 0) {
        state.queuePaused = false;
        state.queuePausedByRestore = false;
        this.emit(sessionId);
        return;
      }
      if (hasRestoredUnsent || appliedSavedQueuePause) this.emit(sessionId);
      else this.maybePersistQueueSnapshot(sessionId);
      return;
    }
    const quotaRecovery = state.recovery;
    const quotaHead = quotaRecovery?.kind === 'queue-head' && this.restoredUsageLimitRecoveries.has(quotaRecovery)
      ? state.pendingQueue.find(item => item.clientId === quotaRecovery.clientId) : undefined;
    const wasQuiet =
      state.pendingQueue.every(item => item === quotaHead) &&
      state.activeTurn === null &&
      state.steeringQueueClientIds.length === 0 &&
      !this.deps.isTurnRunning(sessionId);
    for (const item of restoredQueue) {
      this.restoredQueueItems.add(item);
      if (item.orcaReportDelivery && state.orcaReportsStopped) {
        item.orcaReportDelivery.recoveryBlocked = true;
      } else if (resumableReports.has(item.clientId)) this.restoredOrcaReports.add(item);
    }
    state.pendingQueue = quotaHead
      ? [quotaHead, ...restoredQueue, ...state.pendingQueue.filter(item => item !== quotaHead)]
      : [...restoredQueue, ...state.pendingQueue];
    const unconfirmedReport = restoredQueue.find(item => item.orcaReportDelivery?.steerUnconfirmed || this.restoredUnconfirmedBatch.has(item));
    const hasNonUncertainRestoredItem = restoredQueue.some(item => !isUncertainIsolatedQueueItem(item));
    if (unconfirmedReport) {
      state.queuePaused = true;
      state.queuePausedByRestore = false;
      state.uncertainDeliveryClientId = unconfirmedReport.clientId;
    } else if (!state.queuePaused && hasNonUncertainRestoredItem && (wasQuiet || state.orcaReportsStopped === true)) {
      state.queuePaused = true;
      state.queuePausedByRestore = true;
    }
    if (state.queuePausedByRestore && interruptedHead && this.drainRowAtFront(sessionId, state, interruptedHead)) {
      state.startupDispatch = { clientId: interruptedHead, phase: 'interrupted' };
      log.info('keeping interrupted startup dispatch paused', { sessionId });
    }
    log.info('restored queued input from crash snapshot', {
      sessionId,
      restored: restoredQueue.length,
      paused: state.queuePaused,
      userPaused: savedQueuePausedByUser,
    });
    this.queueRestorePromises.delete(sessionId);
    this.emit(sessionId);
    if (!state.queuePaused || (state.queuePausedByRestore && this.restoredOrcaReports.has(this.queueDispatchHead(state) ?? state.pendingQueue[0])))
      this.scheduleDrain(sessionId, 'queue-snapshot-restored');
  }

  shouldQueueNewTurn(sessionId: string, orcaReport = false, priorHeld?: ReadonlySet<string>): boolean {
    return this.hasExternalInputBlock(sessionId, orcaReport, priorHeld) || this.isDispatchBoundaryBusy(sessionId, this.getState(sessionId));
  }

  hasExternalInputBlock(sessionId: string, orcaReport = false, priorHeld?: ReadonlySet<string>): boolean {
    if (this.deps.loadQueueSnapshot && !this.restoredQueueSessions.has(sessionId)) return true;
    const state = this.getState(sessionId);
    const hasQueuedEntries = priorHeld
      ? state.pendingQueue.some((item) => !isPriorHeldInput(item, priorHeld))
      : state.pendingQueue.length > 0;
    return (
      (orcaReport && state.orcaReportsStopped === true) ||
      hasQueuedEntries ||
      state.pendingCompacts.length > 0 ||
      state.queuePaused ||
      state.queueInteractionLocks.length > 0 ||
      (state.queueEditLocks.size > 0 || state.pendingEdits.size > 0) ||
      state.recovery !== null ||
      this.deps.hasPendingCredentialSwitch?.(sessionId) === true
    );
  }

  hasClaimedWorkForMaintenance(sessionId: string): boolean {
    const state = this.states.get(sessionId);
    return !!state && (this.isDispatchBoundaryBusy(sessionId, state) || state.pendingCompacts.length > 0);
  }

  hasPendingQueuedWork(sessionId: string, priorHeld?: ReadonlySet<string>): boolean {
    const state = this.getState(sessionId);
    return state.pendingCompacts.length > 0 || state.pendingQueue.some((item) =>
      !isUncertainIsolatedQueueItem(item) && (!priorHeld || !isPriorHeldInput(item, priorHeld)),
    );
  }

  hasActiveTurn(sessionId: string): boolean {
    return this.states.get(sessionId)?.activeTurn != null;
  }

  onSessionArchived(sessionId: string): void {
    const state = this.states.get(sessionId);
    if (!state) return;
    for (const item of state.pendingQueue) {
      const capabilityWait = this.botCapabilityRefreshWaits.get(item);
      if (capabilityWait?.timer) clearTimeout(capabilityWait.timer);
      this.botCapabilityRefreshWaits.delete(item);
      if (this.acceptsQueueHold(state, item.clientId)) {
        item.held = true;
        this.pauseBypassInputs.delete(item);
      }
    }
    this.cancelPreparedAutoResume(sessionId, state);
    state.autoResumePending = null;
    this.clearSessionRunningRetry(state);
    this.clearCredentialSwitchWait(state);
    this.cancelRemoteStartupLease(state, { clearProjection: true });
    this.cancelLiveQuotaRecovery(sessionId);
    this.releaseRemoteAutoBridgeWait(sessionId);
    state.usageLimitWait = null;
    state.networkRecoveryWait = null;
    state.providerGroupSwitchHold = null;
    if (state.recovery?.kind === 'queue-head') {
      const recovery = state.recovery;
      const clearWaitError = this.queueHeadWaits.get(recovery) === null;
      this.queueHeadWaits.delete(recovery);
      state.recovery = null;
      if (clearWaitError) {
        state.error = null;
        clearErrorProjectionSignals(state);
      }
    }
    this.cancelScheduledDrain(state);
    this.emit(sessionId);
  }

  *listSessionsPreparingHandoffFirstInput(): Iterable<string> {
    for (const [sessionId, state] of this.states) {
      const clientId = state.handoffFirstInputClientId;
      if (clientId === undefined) continue;
      const active = state.activeTurn;
      if (active?.item?.clientId === clientId || active?.batchItems?.some(item => item.clientId === clientId)) {
        yield sessionId;
      } else if (!state.queuePaused && !state.executionPausedByOwner && !state.recovery
        && !state.queueInteractionLocks.includes(WORKTREE_PROVISIONING_LOCK_ID)
        && state.pendingQueue.some(item => item.clientId === clientId && item.held !== true)) {
        yield sessionId;
      }
    }
  }

  hasQueuedItemWhere(
    sessionId: string,
    predicate: (item: AgentInputQueuedMessage) => boolean,
    opts?: { includeRecovery?: boolean },
  ): boolean {
    const state = this.getState(sessionId);
    if (state.pendingQueue.some(predicate)) return true;
    const activeItem = state.activeTurn?.item;
    if (activeItem && predicate(activeItem) || state.activeTurn?.batchItems?.some(predicate)) return true;
    if (!opts?.includeRecovery) return false;
    const recovery = state.recovery;
    return recovery?.kind === 'active-turn' ? predicate(recovery.item) : false;
  }

  hasKnownClientId(sessionId: string, clientId: string): boolean {
    if (!clientId) return false;
    const state = this.getState(sessionId);
    return (
      state.unsentInputs.has(clientId) ||
      state.pendingQueue.some((item) => item.clientId === clientId) ||
      (state.activeTurn?.batchItems?.some(item => item.clientId === clientId) || state.activeTurn?.item?.clientId === clientId) ||
      state.steeringQueueClientIds.includes(clientId) ||
      this.isInFlightPeerSteer(sessionId, clientId) ||
      state.recentEnqueuedClientIds.includes(clientId) ||
      (state.recovery?.kind === 'active-turn' && state.recovery.item.clientId === clientId)
    );
  }

  hasPendingQueueItem(sessionId: string, clientId: string): boolean {
    return this.getState(sessionId).pendingQueue.some((item) => item.clientId === clientId);
  }

  canDispatchImmediately(sessionId: string): boolean {
    if (this.deps.loadQueueSnapshot && !this.restoredQueueSessions.has(sessionId)) return false;
    const state = this.getState(sessionId);
    if (state.pendingQueue.length > 0 || state.pendingCompacts.length > 0) return false;
    if (state.queuePaused || state.queueAbortPending) return false;
    if (state.queueInteractionLocks.length > 0 || state.steeringQueueClientIds.length > 0) return false;
    if (state.recovery) return false;
    if (this.deps.hasPendingCredentialSwitch?.(sessionId)) return false;
    return !this.isDispatchBoundaryBusy(sessionId, state);
  }

  isQueueRestored(sessionId: string): boolean {
    return !this.deps.loadQueueSnapshot || this.restoredQueueSessions.has(sessionId);
  }

  isQueuePaused(sessionId: string): boolean {
    const state = this.getState(sessionId);
    return state.queuePaused || state.queueInteractionLocks.includes('execution-pause');
  }

  hasPendingInterruptionContinuation(sessionId: string, isWorker = false): boolean {
    const state = this.states.get(sessionId);
    const active = state?.activeTurn?.item;
    return !!(active && isUiContinuationItem(active))
      || !!state && state.pendingQueue.some(isUiContinuationItem) && (!state.queuePaused || (isWorker
        ? this.canResumeStartupInterruptedWorker(sessionId)
        : this.canResumeStartupInterruptedTurn(sessionId)));
  }

  canResumeStartupInterruptedTurn(sessionId: string): boolean {
    const state = this.getState(sessionId);
    return !state.startupDispatch && this.isQueueRestored(sessionId) && !this.isDispatchBoundaryBusy(sessionId, state)
      && state.orcaReportsStopped !== true && state.lastUserActionAt === null
      && !state.recovery && !state.error && !state.autoResumePending
      && state.queueInteractionLocks.length === 0 && state.uncertainDeliveryClientId === null
      && (!state.queuePaused || state.queuePausedByRestore)
      && state.pendingQueue.every(item => state.queuePausedByRestore && this.restoredQueueItems.has(item));
  }

  canResumeStartupInterruptedWorker(sessionId: string): boolean {
    const state = this.getState(sessionId);
    return this.canResumeStartupInterruptedTurn(sessionId) && state.pendingCompacts.length === 0
      && (state.pendingQueue.length === 0 || (this.canAutoReleaseRestorePausedQueue(state)
        && !state.pendingQueue.some(isUiContinuationItem)));
  }

  enqueueStartupInterruptedContinuation(sessionId: string, item: AgentInputQueuedMessage): boolean {
    if (!this.canResumeStartupInterruptedTurn(sessionId) || !isUiContinuationItem(captureOriginalSyntheticTrigger(item))) {
      return false;
    }
    this.enqueue(sessionId, item, { [startupInterruptedContinuation]: true });
    return true;
  }

  resumeRestoredQueueForStartup(sessionId: string): boolean {
    const state = this.getState(sessionId);
    if (
      !this.isQueueRestored(sessionId) ||
      this.isDispatchBoundaryBusy(sessionId, state) ||
      state.lastUserActionAt !== null ||
      !this.canAutoReleaseRestorePausedQueue(state)
    ) {
      return false;
    }
    void this.releaseRestoredQueue(sessionId, state, 'startup-restored-queue');
    return true;
  }

  private async releaseRestoredQueue(
    sessionId: string, state: SessionInputState, reason: 'startup-restored-queue' | 'turn-done',
  ): Promise<void> {
    const head = this.drainQueueHead(sessionId, state);
    if (head && this.restoredQueueItems.has(head)) {
      const attempt: NonNullable<SessionInputState['startupDispatch']> = { clientId: head.clientId, phase: 'writing' };
      const generation = state.generation;
      const lastAction = state.lastUserActionAt;
      state.startupDispatch = attempt;
      try {
        await this.maybePersistQueueSnapshot(sessionId);
      } catch {
        if (state.startupDispatch === attempt) delete state.startupDispatch;
        log.warn('keeping restored queue paused after startup snapshot write failed', { sessionId });
        return;
      }
      if (this.states.get(sessionId) !== state || state.startupDispatch !== attempt) return;
      delete state.startupDispatch;
      if (state.generation !== generation || state.lastUserActionAt !== lastAction ||
        this.drainQueueHead(sessionId, state) !== head || !this.canAutoReleaseRestorePausedQueue(state) ||
        (reason === 'startup-restored-queue' && this.isDispatchBoundaryBusy(sessionId, state))) {
        this.maybePersistQueueSnapshot(sessionId);
        return;
      }
      attempt.phase = 'released';
      state.startupDispatch = attempt;
    }
    state.queuePaused = false;
    state.queuePausedByRestore = false;
    log.info('released restore-paused queue', { sessionId, reason, remainingQueued: state.pendingQueue.length });
    this.emit(sessionId);
    this.scheduleDrain(sessionId, reason);
  }

  private canAutoReleaseRestorePausedQueue(state: SessionInputState): boolean {
    const head = this.queueDispatchHead(state) ?? state.pendingQueue[0];
    const now = this.deps.now?.() ?? Date.now();
    return Boolean(
      state.queuePaused &&
      state.queuePausedByRestore &&
      !state.startupDispatch &&
      state.orcaReportsStopped !== true &&
      head &&
      !this.queuedRemoteCompatRefusals.has(head) &&
      !state.recovery &&
      !state.error &&
      !state.autoResumePending &&
      !state.queueAbortPending &&
      state.queueInteractionLocks.length === 0 &&
      state.pendingQueue.every(item => {
        if (isAutomaticOriginItem(item)) return true;
        const acceptedAt = item.hostAcceptedAtMs;
        return typeof acceptedAt === 'number' && Number.isSafeInteger(acceptedAt) && acceptedAt > 0 &&
          acceptedAt <= now && now - acceptedAt <= RESTORED_INPUT_AUTO_RESUME_MAX_AGE_MS;
      }),
    );
  }

  hasActiveTurnForRewind(sessionId: string): boolean {
    return this.isDispatchBoundaryBusy(sessionId, this.getState(sessionId));
  }

  async waitForRewindBoundaryIdle(
    sessionId: string,
    timeoutMs: number,
    pollIntervalMs = REWIND_BOUNDARY_POLL_INTERVAL_MS,
  ): Promise<boolean> {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    while (this.hasActiveTurnForRewind(sessionId)) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) return false;
      await new Promise<void>((resolve) =>
        setTimeout(resolve, Math.min(Math.max(1, pollIntervalMs), remainingMs)),
      );
    }
    return true;
  }

  async releaseRewindLockWhenIdle(sessionId: string, lockId: string): Promise<void> {
    await this.waitForRewindBoundaryIdle(sessionId, Number.POSITIVE_INFINITY, 1_000);
    this.pausePendingQueueForRewind(sessionId);
    this.setInteractionLock(sessionId, lockId, false);
  }

  pausePendingQueueForRewind(sessionId: string): AgentInputProjection {
    const state = this.getState(sessionId);
    this.blockAutomaticOrcaReports(state);
    state.queuePaused = state.pendingQueue.length > 0 || state.pendingCompacts.length > 0;
    state.queuePausedByRestore = false;
    this.emit(sessionId);
    return this.getProjection(sessionId);
  }

  private blockAutomaticOrcaReports(state: SessionInputState): void {
    state.orcaReportsStopped = true;
    for (const item of [...state.pendingQueue, ...(state.activeTurn?.batchItems ?? (state.activeTurn?.item ? [state.activeTurn.item] : []))]) {
      if (item.orcaReportDelivery) item.orcaReportDelivery.recoveryBlocked = true;
      this.restoredOrcaReports.delete(item);
    }
  }

  private static readonly RECENT_ENQUEUED_CLIENT_IDS_LIMIT = 32;

  private isDuplicateEnqueueClientId(
    sessionId: string,
    state: SessionInputState,
    clientId: string,
    opts?: { ignoreInFlightPeerSteer?: boolean },
  ): boolean {
    if (!clientId) return false;
    return (
      state.unsentInputs.has(clientId) ||
      state.pendingQueue.some((q) => q.clientId === clientId) ||
      (state.activeTurn?.batchItems?.some(item => item.clientId === clientId) || state.activeTurn?.item?.clientId === clientId) ||
      state.steeringQueueClientIds.includes(clientId) ||
      (!opts?.ignoreInFlightPeerSteer && this.isInFlightPeerSteer(sessionId, clientId)) ||
      state.recentEnqueuedClientIds.includes(clientId) ||
      state.settledUncertainPeerClientIds.has(clientId) ||
      state.isolatedUncertainPeerClientIds.has(clientId)
    );
  }

  private rememberEnqueuedClientId(state: SessionInputState, clientId: string): void {
    if (!clientId) return;
    if (state.withdrawnQueueClientIds.includes(clientId)) {
      state.withdrawnQueueClientIds = state.withdrawnQueueClientIds.filter((id) => id !== clientId);
    }
    state.recentEnqueuedClientIds = state.recentEnqueuedClientIds.filter(
      (knownClientId) => knownClientId !== clientId,
    );
    state.recentEnqueuedClientIds.push(clientId);
    if (
      state.recentEnqueuedClientIds.length > AgentInputCoordinator.RECENT_ENQUEUED_CLIENT_IDS_LIMIT
    ) {
      state.recentEnqueuedClientIds.shift();
    }
  }

  async enqueueDurably(
    sessionId: string,
    item: AgentInputQueuedMessage,
    ownerIsCurrent: () => boolean = () => true,
    onQueueOwned?: () => void,
    options?: { beforeNewInput?: () => void; inputIsCurrent?: () => boolean; preserveExistingRecovery?: boolean },
  ): Promise<void> {
    const state = this.getState(sessionId);
    const generation = state.generation;
    await this.ensureQueueRestored(sessionId);
    const current = () => ownerIsCurrent() && this.states.get(sessionId) === state;
    if (!current() || state.generation !== generation || !this.deps.awaitQueuePersistence
      || options?.inputIsCurrent?.() === false) throw new Error('Durable input is unavailable');
    if (isOrcaPeerDeliveryItem(item)) {
      if (
        this.hasUncertainPeerDeliveryItem(sessionId, item.clientId)
        || this.hasUncertainPeerDeliveryRecovery(sessionId, item.clientId)
      ) {
        throw new Error('Peer steer delivery outcome is unknown; parked for reconciliation.');
      }
      const receiptState = await this.probePeerDeliveryReceipt(sessionId, item.clientId);
      if (!current() || state.generation !== generation || options?.inputIsCurrent?.() === false) {
        throw new Error('Durable input is unavailable');
      }
      if (receiptState === 'accepted' || (receiptState === 'unconfigured' && state.settledUncertainPeerClientIds.has(item.clientId))) {
        state.settledUncertainPeerClientIds.add(item.clientId);
        return;
      }
      if (receiptState === 'merged') {
        throw new Error('Peer message was already merged into another queued message');
      }
      if (receiptState === 'removed') {
        throw new Error('Peer message was already removed');
      }
      if (receiptState === 'read-error') {
        throw new Error('Peer delivery receipt check unavailable');
      }
    }
    const lock = `durable-input:${item.clientId}`;
    this.setInteractionLock(sessionId, lock, true);
    let admitted: AgentInputQueuedMessage | undefined;
    try {
      let duplicate = false;
      this.enqueue(sessionId, item, {
        beforeNewInput: options?.beforeNewInput,
        preserveExistingRecovery: options?.preserveExistingRecovery,
        onDuplicate: () => { duplicate = true; },
      });
      const queued = state.pendingQueue.find(entry => entry.clientId === item.clientId);
      if (queued) {
        if (!duplicate) admitted = queued;
        onQueueOwned?.();
      }
      await this.deps.awaitQueuePersistence(sessionId);
      if (!current() || options?.inputIsCurrent?.() === false
        || !state.pendingQueue.some(queued => queued.clientId === item.clientId)) {
        throw new Error('Durable input was cancelled');
      }
    } catch (error) {
      if (current() && admitted && state.pendingQueue.includes(admitted)) {
        this.removeQueuedInput(sessionId, item.clientId, true);
      }
      throw error;
    } finally {
      if (current()) this.setInteractionLock(sessionId, lock, false);
    }
  }

  enqueue(
    sessionId: string,
    item: AgentInputQueuedMessage,
    opts?: {
      wasFirst?: boolean;
      handoffFirstInput?: boolean;
      sendAtMs?: number;
      resumeRestorePausedQueue?: boolean;
      manualUiSend?: boolean;
      deferDrain?: boolean;
      onDuplicate?: () => void;
      beforeNewInput?: () => void;
      preserveExistingRecovery?: boolean;
      [startupInterruptedContinuation]?: true;
    },
    sharedReconnectTarget?: Session,
  ): AgentInputProjection {
    const state = this.getState(sessionId);
    item = captureOriginalSyntheticTrigger(stripHostOwnedQueueMarkers(item));
    stampHostWakeInput(sessionId, item);
    assertSharedTaskQueueMutation(getDeviceLinkInvokeContext()?.sharedTask, sessionId, 'input.send');
    if (this.isDuplicateEnqueueClientId(sessionId, state, item.clientId)) {
      log.info('enqueue ignored: duplicate clientId (control-side resend)', {
        sessionId,
        clientId: item.clientId,
      });
      opts?.onDuplicate?.();
      return this.getProjection(sessionId);
    }
    if (this.hasUnknownOutcome(state) && isUiContinuationItem(item)) {
      opts?.onDuplicate?.();
      return this.getProjection(sessionId);
    }
    if (isOrcaPeerDeliveryItem(item) && !this.peerCollabEnabled()) {
      log.info('enqueue rejected: orca peer collaboration is disabled', {
        sessionId,
        clientId: item.clientId,
      });
      return this.getProjection(sessionId);
    }
    if (
      isOrcaPeerDeliveryItem(item)
      && (this.findMergedPeerSurvivor(sessionId, item.clientId) || state.mergedPeerTargets.has(item.clientId))
    ) {
      log.info('enqueue ignored: peer clientId already merged into another queued message', {
        sessionId,
        clientId: item.clientId,
      });
      opts?.onDuplicate?.();
      return this.getProjection(sessionId);
    }
    opts?.beforeNewInput?.();
    this.deps.assertNewInputAccepted?.();
    item = stampHostAcceptedAt(item, state.clearBoundaryMs);
    if (opts?.manualUiSend && isManualUiOrigin(item.origin) && !item.autoResume && !item.originalSyntheticTrigger) {
      this.manualUiInputs.set(item, getDeviceLinkInvokeContext() ? 'device-link' : 'local');
    }
    if (sharedReconnectTarget && !item.autoResume && !item.originalSyntheticTrigger) {
      this.localSessionReconnectTargets.set(item, sharedReconnectTarget);
    }
    if (item.origin?.kind === 'orca' && item.orcaReportDelivery) {
      if (state.orcaReportsStopped
        || state.queueInteractionLocks.includes(SESSION_REWIND_INPUT_LOCK_ID)) {
        item.orcaReportDelivery.recoveryBlocked = true;
        if (!state.queuePaused) {
          state.queuePaused = true;
          state.queuePausedByRestore = true;
        }
      } else if (!item.orcaReportDelivery.recoveryBlocked) {
        this.restoredOrcaReports.add(item);
      }
    }
    if (item.origin?.kind === 'session' && !item.autoResume && !item.originalSyntheticTrigger) {
      this.freshSessionInputs.add(item);
    }
    this.rememberEnqueuedClientId(state, item.clientId);
    if (opts?.handoffFirstInput) state.handoffFirstInputClientId = item.clientId;
    const schedulerOrigin = isSchedulerOriginItem(item) && !isManualSchedulerContinuation(item);
    const liveQuotaSendPending = state.activeTurn?.liveQuotaSendPending === true;
    const automaticOrigin = isAutomaticOriginItem(item)
      || (liveQuotaSendPending && !!item.sourcePlugin && !isManualSchedulerContinuation(item));
    const queuesBehindQuotaReopen = state.activeTurn?.reopenQuotaOfferCaptured === true && !isUiContinuationItem(item);
    const preservesSharedReconnect = liveQuotaSendPending && automaticOrigin;
    const uiContinuation = isUiContinuationItem(item) && !preservesSharedReconnect;
    if (!automaticOrigin && !opts?.preserveExistingRecovery) state.orcaReportsStopped = false;
    const existingRecovery = state.recovery;
    const recoveringReport = existingRecovery?.kind === 'queue-head'
      ? state.pendingQueue.find((row) => row.clientId === existingRecovery.clientId) : undefined;
    const preservesReportRecovery = item.origin?.kind === 'orca' && Boolean(item.orcaReportDelivery)
      && state.autoResumePending?.reason === 'orca-report-preparation'
      && state.recovery?.kind === 'queue-head'
      && recoveringReport?.origin?.kind === 'orca' && Boolean(recoveringReport.orcaReportDelivery)
      && !recoveringReport.orcaReportDelivery?.recoveryBlocked;
    const preservesStartupAdmissionRecovery = automaticOrigin
      && state.recovery?.kind === 'queue-head'
      && Boolean(this.drainRowAtFront(sessionId, state, state.recovery.clientId))
      && Boolean(this.pendingStartupAdmissionInput(state));
    const preservesRemoteStartupRecovery = automaticOrigin
      && state.recovery?.kind === 'queue-head'
      && state.remoteStartupLease !== null
      && Boolean(this.drainRowAtFront(sessionId, state, state.remoteStartupLease.clientId));
    const preservesExistingRecovery =
      schedulerOrigin || preservesReportRecovery || preservesStartupAdmissionRecovery || preservesRemoteStartupRecovery
      || opts?.preserveExistingRecovery === true;
    const preservesAutoResume = preservesSharedReconnect || preservesExistingRecovery || queuesBehindQuotaReopen;
    if (!preservesAutoResume) {
      this.cancelPreparedAutoResume(sessionId, state);
    }
    if (uiContinuation) {
      if (state.recovery?.kind !== 'queue-head') {
        this.deps.onUiRetry?.(sessionId, item.clientId, opts?.[startupInterruptedContinuation] ? 'auto' : 'manual');
      }
    } else if ((automaticOrigin || item.silent === true) && !preservesExistingRecovery) {
      if (preservesSharedReconnect || queuesBehindQuotaReopen) this.deps.onAutomaticEnqueue?.(sessionId, item, true);
      else this.deps.onAutomaticEnqueue?.(sessionId, item);
    } else if (!automaticOrigin && item.silent !== true && !opts?.preserveExistingRecovery) {
      this.deps.onUserEnqueue?.(sessionId);
      if (!item.autoResume && isOwnerOwnMessage({ ...item, appMessageGuard: queuedAppMessageGuard(item) }) && !getDeviceLinkInvokeContext()?.sharedTask) {
        this.deps.onOwnerMessage?.(sessionId, item);
      }
    }
    if (
      state.queuePaused
      && state.queuePausedByRestore
      && (
        opts?.resumeRestorePausedQueue
        || (
          !item.orcaReportDelivery?.recoveryBlocked
          && state.pendingQueue.length > 0
          && state.pendingQueue.every((queued) => queued.held === true)
        )
      )
    ) {
      state.queuePaused = false;
      state.queuePausedByRestore = false;
      log.info('crash recovery queue pause lifted on new input', {
        sessionId,
        clientId: item.clientId,
      });
    }
    const queueHeadRecovery = state.recovery;
    const failedQueueHeadForUiContinue =
      queueHeadRecovery?.kind === 'queue-head' && !automaticOrigin && uiContinuation
        ? this.drainRowAtFront(sessionId, state, queueHeadRecovery.clientId)
        : undefined;
    const retryCodexSharedLink = !automaticOrigin && !schedulerOrigin && !opts?.preserveExistingRecovery && item.silent !== true && item.origin?.kind !== 'orca'
      && this.shouldRetryCodexSharedAuthLink(sessionId, state, failedQueueHeadForUiContinue ?? item);
    if (retryCodexSharedLink) {
      this.codexSharedLinkErrorSessions.delete(state);
    }
    if (!preservesAutoResume) this.clearTurnRecoveryForNewInput(state, this.isOwnerTakeoverInput(item));
    const currentQueueHeadRecovery = state.recovery;
    if (currentQueueHeadRecovery?.kind === 'queue-head' && !automaticOrigin && !opts?.preserveExistingRecovery &&
      (!this.queueHeadWaits.has(currentQueueHeadRecovery) || uiContinuation)) {
      const abandonedClientId = currentQueueHeadRecovery.clientId;
      if (uiContinuation) {
        const retryHead = this.drainRowAtFront(sessionId, state, abandonedClientId);
        if (!opts?.[startupInterruptedContinuation] && this.isUnverifiedCodexAccountReadRetry(retryHead)) {
          this.explicitlyResumedUnverifiedCodex.add(retryHead!);
        }
        const failedHead = retryCodexSharedLink
          ? retryHead : undefined;
        if (failedHead) this.codexSharedLinkRetryItems.add(failedHead);
        state.error = null;
        clearErrorProjectionSignals(state);
        state.stickyError = null;
        state.recovery = null;
        log.info('ui continue resets queue-head recovery; resending failed head', {
          sessionId,
          clientId: abandonedClientId,
        });
        this.noteUserAction(sessionId);
        this.emit(sessionId);
        this.scheduleDrain(sessionId, 'ui-continue-queue-head-unlock');
        return this.getProjection(sessionId);
      }
      this.retireFailedQueueHead(sessionId, state, abandonedClientId);
    }
    if (retryCodexSharedLink) {
      this.codexSharedLinkRetryItems.add(item);
    }
    if (uiContinuation) {
      if (opts?.[startupInterruptedContinuation] && state.queuePausedByRestore) this.restorePauseBypassItems.add(item);
      this.prependQueueHeadIfMissing(state, item);
      if (
        state.credentialSwitchWait &&
        !this.drainRowAtFront(sessionId, state, state.credentialSwitchWait.clientId)
      ) {
        this.clearCredentialSwitchWait(state);
      }
    } else {
      state.pendingQueue.push(item);
    }
    if (!automaticOrigin && item.silent !== true && !opts?.preserveExistingRecovery) {
      if (uiContinuation) {
        if (!opts?.[startupInterruptedContinuation]) this.noteUserAction(sessionId);
      } else this.touchUserSend(sessionId, opts?.sendAtMs, queuesBehindQuotaReopen);
    }
    if (this.getDrainableHead(sessionId, state) === item) {
      if (opts?.deferDrain === true) {
        this.emit(sessionId);
        this.scheduleDrain(sessionId, 'enqueue-deferred');
      } else {
        if (!automaticOrigin && !uiContinuation && item.silent !== true) {
          this.deps.previewQueuedUserTurn?.(sessionId, item);
        }
        void this.drain(sessionId, 'enqueue-immediate');
      }
    } else {
      this.emit(sessionId);
      this.scheduleDrain(sessionId, 'enqueue');
      this.scheduleExternalTurnRetryIfNeeded(sessionId, state, 'enqueue');
    }
    return this.getProjection(sessionId);
  }

  reserveNextInput(
    sessionId: string,
    item: AgentInputQueuedMessage,
    opts?: { onDuplicate?: () => void; onReserved?: () => void; beforeNewInput?: () => void },
  ): { projection: AgentInputProjection; reserved: boolean } {
    const state = this.getState(sessionId);
    item = captureOriginalSyntheticTrigger(stripHostOwnedQueueMarkers(item));
    if (this.isDuplicateEnqueueClientId(sessionId, state, item.clientId)) {
      log.info('priority enqueue ignored: duplicate clientId', {
        sessionId,
        clientId: item.clientId,
      });
      opts?.onDuplicate?.();
      return { projection: this.getProjection(sessionId), reserved: false };
    }

    opts?.beforeNewInput?.();
    this.deps.assertNewInputAccepted?.();
    item = stampHostAcceptedAt(item, state.clearBoundaryMs);
    this.priorityInputs.add(item);
    this.rememberEnqueuedClientId(state, item.clientId);
    this.cancelRemoteStartupLease(state, { clearProjection: true });
    this.cancelPreparedAutoResume(sessionId, state);
    this.deps.onAutomaticEnqueue?.(sessionId, item);
    state.autoResumePending = null;
    state.autoResumeAttemptToken = null;
    markPendingTerminalSupersededByUser(state.activeTurn);
    this.abandonActiveTurnRecoveryForUserAction(state);
    this.clearErrorUnlessQueueHeadBlocked(state);
    this.prependQueueHeadIfMissing(state, item);
    if (
      state.credentialSwitchWait &&
      !this.drainRowAtFront(sessionId, state, state.credentialSwitchWait.clientId)
    ) {
      this.clearCredentialSwitchWait(state);
    }

    opts?.onReserved?.();

    this.emit(sessionId);
    this.scheduleDrain(sessionId, 'priority-enqueue');
    this.scheduleExternalTurnRetryIfNeeded(sessionId, state, 'priority-enqueue');
    return { projection: this.getProjection(sessionId), reserved: true };
  }

  async compact(
    sessionId: string,
    createOpts: AgentInputCreateOpts,
    opts?: { userName?: string; beforeMutation?: () => Promise<void>; ownerConfirmed?: boolean },
  ): Promise<AgentInputProjection> {
    const state = this.getState(sessionId);
    this.deps.assertNewInputAccepted?.();
    this.cancelPreparedAutoResume(sessionId, state);
    this.deps.onUserEnqueue?.(sessionId);
    this.abandonActiveTurnRecoveryForUserAction(
      state,
      opts?.ownerConfirmed === true && !getDeviceLinkInvokeContext()?.sharedTask,
    );
    if (state.recovery) {
      log.info('compact ignored while dispatch boundary is busy', { sessionId });
      state.error = 'Cannot compact while the session is busy';
      clearErrorProjectionSignals(state);
      this.emit(sessionId);
      return this.getProjection(sessionId);
    }
    this.clearErrorUnlessQueueHeadBlocked(state);

    const request: PendingCompactRequest = {
      createOpts,
      userName: opts?.userName,
      beforeMutation: opts?.beforeMutation,
      waitForClientIds: state.pendingQueue.map((item) => item.clientId),
    };

    if (
      this.isDispatchBoundaryBusy(sessionId, state) ||
      this.deps.hasPendingCredentialSwitch?.(sessionId) === true ||
      hasQueuedCompactBarrier(state)
    ) {
      state.pendingCompacts.push(request);
      this.emit(sessionId);
      this.scheduleDrain(sessionId, 'compact-queued');
      this.scheduleExternalTurnRetryIfNeeded(sessionId, state, 'compact-queued');
      return this.getProjection(sessionId);
    }

    return this.dispatchCompact(sessionId, request, 'compact-immediate');
  }

  private async dispatchCompact(
    sessionId: string,
    request: PendingCompactRequest,
    reason: string,
  ): Promise<AgentInputProjection> {
    const state = this.getState(sessionId);
    this.invalidateAbortBoundaryForNewTurn(state);
    const active: ActiveTurn = {
      item: null,
      delivery: 'turn',
      messageUuid: crypto.randomUUID(),
      createdAt: new Date().toISOString(),
      generation: state.generation,
      clearBoundaryMs: state.clearBoundaryMs,
      persisted: false,
      persisting: false,
      sendStarted: false,
      dispatchLifecycle: 'preparing',
      pendingTerminalEvent: null,
      continuationOwnerClientId: null,
      controlKind: 'compact',
      vendorTurnGeneration: null,
    };
    state.activeTurn = active;
    this.emit(sessionId);

    try {
      if (request.beforeMutation) await request.beforeMutation();
      if (!this.isActiveTurnCurrent(sessionId, active)) return this.getProjection(sessionId);
      active.sendStarted = true;
      active.dispatchLifecycle = 'sending';
      const result = await this.deps.sendToAgent(
        sessionId,
        { type: 'user', content: '/compact' },
        request.createOpts,
        {
          messageUuid: active.messageUuid,
          userName: request.userName,
          throwOnStartFailure: true,
          expectedClearBoundaryMs: active.clearBoundaryMs,
          expectedInputGeneration: active.generation,
          ...(request.beforeMutation ? { [MCP_APP_MESSAGE_GUARD]: request.beforeMutation } : {}),
          onVendorTurnReserved: (generation) =>
            this.captureReservedVendorGeneration(sessionId, active, generation),
        },
      );
      if (!this.isActiveTurnCurrent(sessionId, active)) return this.getProjection(sessionId);
      const receipt = compactDispatchReceipt(result);
      if (receipt.state === 'waiting') {
        return this.deferCompactAfterSessionRunning(sessionId, active, request, reason, receipt.message);
      }
      if (receipt.state === 'refused') {
        const latest = this.getState(sessionId);
        latest.activeTurn = null;
        latest.error = receipt.message;
        clearErrorProjectionSignals(latest);
        latest.stickyError = null;
        latest.recovery = null;
        log.warn('compact not dispatched', {
          sessionId,
          reason,
          ...sendFailureLogFields(receipt.failure),
        });
        this.emit(sessionId);
        this.deps.onQueueEmptied?.(sessionId);
        this.scheduleDrain(sessionId, 'compact-not-dispatched');
        return this.getProjection(sessionId);
      }
      this.markActiveTurnDispatched(sessionId, active);
      if (active.pendingTerminalEvent) {
        this.settlePendingTerminalEventAfterPersist(sessionId, active);
        return this.getProjection(sessionId);
      }
      this.emit(sessionId);
      return this.getProjection(sessionId);
    } catch (err) {
      if (!this.isActiveTurnCurrent(sessionId, active)) return this.getProjection(sessionId);
      const receipt = compactDispatchException(err, errorMessage(err), active.sendStarted);
      if (receipt.state === 'waiting') {
        return this.deferCompactAfterSessionRunning(sessionId, active, request, reason, receipt.message);
      }
      const latest = this.getState(sessionId);
      latest.activeTurn = null;
      latest.error = receipt.message;
      clearErrorProjectionSignals(latest);
      latest.stickyError = null;
      latest.recovery = null;
      log.warn('compact dispatch failed', {
        sessionId,
        reason,
        error: latest.error,
      });
      this.emit(sessionId);
      this.deps.onQueueEmptied?.(sessionId);
      this.scheduleDrain(sessionId, 'compact-dispatch-failed');
      return this.getProjection(sessionId);
    }
  }

  private peerCollabEnabled(): boolean {
    return (this.deps.isOrcaPeerCollabEnabled ?? isOrcaPeerCollabEnabled)();
  }

  private isProvisionalOrcaBatchClientId(sessionId: string, clientId: string): boolean {
    const state = this.states.get(sessionId);
    if (!state) return false;
    const pending = state.pendingQueue.find((item) => item.clientId === clientId);
    if (pending && this.orcaBatchDispatch.has(pending)) return true;
    const active = state.activeTurn;
    if (!active) return false;
    const activeItems = active.batchItems ?? (active.item ? [active.item] : []);
    const activeMatch = activeItems.find((item) => item.clientId === clientId);
    return !!activeMatch && this.orcaBatchDispatch.has(activeMatch);
  }

  private findMergedPeerSurvivor(sessionId: string, clientId: string): AgentInputQueuedMessage | null {
    if (!clientId) return null;
    const state = this.states.get(sessionId);
    if (!state) return null;
    const matches = (item: AgentInputQueuedMessage | null | undefined): boolean =>
      Boolean(item && isOrcaPeerDeliveryItem(item) && item.mergedDeliveryClientIds?.includes(clientId));
    const queued = state.pendingQueue.find(matches);
    if (queued) return queued;
    const activeItems = state.activeTurn?.batchItems ?? (state.activeTurn?.item ? [state.activeTurn.item] : []);
    const active = activeItems.find(matches);
    if (active) return active;
    const direct = state.directSteeringItems.find(matches);
    if (direct) return direct;
    return this.getRetryableActiveTurnRecoveryItems(state).find(matches) ?? null;
  }

  getMergedPeerSurvivorClientId(sessionId: string, clientId: string): string | null {
    return this.findMergedPeerSurvivor(sessionId, clientId)?.clientId ?? null;
  }

  async checkPeerDeliveryReceipt(sessionId: string, clientId: string): Promise<PeerDeliveryReceiptState> {
    if (!this.isQueueRestored(sessionId)) {
      try {
        await this.ensureQueueRestored(sessionId);
      } catch {
        return 'read-error';
      }
    }
    if (
      this.hasUncertainPeerDeliveryItem(sessionId, clientId)
      || this.hasUncertainPeerDeliveryRecovery(sessionId, clientId)
    ) {
      return 'uncertain';
    }
    const mergedSurvivor = this.findMergedPeerSurvivor(sessionId, clientId);
    if (mergedSurvivor) {
      return isUncertainIsolatedQueueItem(mergedSurvivor) ? 'uncertain' : 'merged';
    }
    const currentState = this.states.get(sessionId);
    if (
      currentState?.pendingQueue.some(
        (queued) =>
          queued.clientId === clientId
          && queued.orcaPeerDelivery?.reclaimedUnconsumedSteer === true,
      )
    ) {
      return 'absent';
    }
    return this.probePeerDeliveryReceipt(sessionId, clientId);
  }

  private async probePeerDeliveryReceipt(
    sessionId: string,
    clientId: string,
  ): Promise<Exclude<PeerDeliveryReceiptState, 'uncertain'>> {
    if (!clientId) return 'unconfigured';
    if (!this.isQueueRestored(sessionId)) {
      try {
        await this.ensureQueueRestored(sessionId);
      } catch {
        return 'read-error';
      }
    }
    if (this.findMergedPeerSurvivor(sessionId, clientId)) return 'merged';
    let rawState: Exclude<PeerDeliveryReceiptState, 'uncertain'>;
    if (this.deps.readPersistedInputReceipts) {
      try {
        const states = await this.deps.readPersistedInputReceipts(sessionId, [clientId]);
        rawState = states.get(clientId) ?? 'absent';
      } catch {
        return 'read-error';
      }
    } else if (this.deps.getPersistedClientIds) {
      try {
        const persisted = await this.deps.getPersistedClientIds(sessionId, [clientId]);
        rawState = persisted.has(clientId) ? 'accepted' : 'absent';
      } catch {
        return 'read-error';
      }
    } else {
      return this.states.get(sessionId)?.mergedPeerTargets.has(clientId) ? 'removed' : 'unconfigured';
    }
    if (rawState === 'accepted' && this.isProvisionalOrcaBatchClientId(sessionId, clientId)) {
      return 'absent';
    }
    if (rawState === 'absent' && this.states.get(sessionId)?.mergedPeerTargets.has(clientId)) {
      return 'removed';
    }
    return rawState;
  }

  async steerControlInput(
    sessionId: string,
    target: { item: AgentInputQueuedMessage; touchUserSend?: boolean } | { queuedClientId: string },
    expectedTurn: { session: object; turnGeneration: number; beforeMutation?: () => Promise<void> },
  ): Promise<ControlSteerOutcome> {
    return this.resumeDrainAfterSteer(sessionId, async () => {
      const { detail, observedCalled, fromQueue, isPeer, clientId } = await this.steerControlInputDetailWithinBoundary(
        sessionId,
        target,
        expectedTurn,
      );
      if (!isPeer) {
        if (detail.kind === 'steered') return 'steered';
        if (detail.kind === 'rejected' || detail.kind === 'gone') return 'rejected';
        if (observedCalled && clientId && this.hasPendingQueueItem(sessionId, clientId)) {
          return 'queued';
        }
        return 'not-attempted';
      }
      if (detail.kind === 'steered') return 'steered';
      if (detail.kind === 'uncertain') return 'queued';
      if (detail.kind === 'rejected' || detail.kind === 'gone') return 'rejected';
      if (observedCalled && fromQueue && clientId && this.hasPendingQueueItem(sessionId, clientId)) {
        return 'queued';
      }
      return 'not-attempted';
    });
  }

  async steerControlInputWithOutcome(
    sessionId: string,
    target: { item: AgentInputQueuedMessage; touchUserSend?: boolean } | { queuedClientId: string },
    expectedTurn: { session: object; turnGeneration: number; beforeMutation?: () => Promise<void> },
  ): Promise<ControlSteerDetailOutcome> {
    return this.resumeDrainAfterSteer(
      sessionId,
      async () => (await this.steerControlInputDetailWithinBoundary(sessionId, target, expectedTurn)).detail,
    );
  }

  private async steerControlInputDetailWithinBoundary(
    sessionId: string,
    target: { item: AgentInputQueuedMessage; touchUserSend?: boolean } | { queuedClientId: string },
    expectedTurn: { session: object; turnGeneration: number; beforeMutation?: () => Promise<void> },
  ): Promise<{
    detail: ControlSteerDetailOutcome;
    observedCalled: boolean;
    fromQueue: boolean;
    isPeer: boolean;
    clientId: string | null;
  }> {
    if (!this.restoredQueueSessions.has(sessionId)) {
      await this.ensureQueueRestored(sessionId).catch(() => undefined);
    }
    const state = this.getState(sessionId);
    const fromQueue = 'queuedClientId' in target;
    const item = fromQueue
      ? state.pendingQueue.find((queued) => queued.clientId === target.queuedClientId)
      : target.item;
    if (!item) {
      return { detail: { kind: 'gone' }, observedCalled: false, fromQueue, isPeer: false, clientId: null };
    }
    const isPeer = isOrcaPeerDeliveryItem(item);
    const existingQueued = fromQueue
      ? item
      : state.pendingQueue.find((queued) => queued.clientId === item.clientId);
    if (
      isUncertainIsolatedQueueItem(existingQueued)
      || (!fromQueue && this.hasUncertainPeerDeliveryRecovery(sessionId, item.clientId))
    ) {
      return {
        detail: { kind: 'uncertain', reason: 'STEER_UNCERTAIN', isolated: true },
        observedCalled: false,
        fromQueue,
        isPeer: isPeer || isUncertainIsolatedQueueItem(existingQueued),
        clientId: item.clientId,
      };
    }
    if (!fromQueue && isPeer) {
      const receiptState = await this.probePeerDeliveryReceipt(sessionId, item.clientId);
      if (receiptState === 'accepted' || (receiptState === 'unconfigured' && state.settledUncertainPeerClientIds.has(item.clientId))) {
        state.settledUncertainPeerClientIds.add(item.clientId);
        return {
          detail: { kind: 'steered' },
          observedCalled: false,
          fromQueue,
          isPeer,
          clientId: item.clientId,
        };
      }
      if (receiptState === 'merged' || receiptState === 'removed' || receiptState === 'read-error') {
        return {
          detail: {
            kind: 'rejected',
            reason: 'STEER_REJECTED',
            message: receiptState === 'merged'
              ? 'Peer message was already merged into another queued message'
              : receiptState === 'removed'
                ? 'Peer message was already removed'
                : 'Peer delivery receipt check unavailable',
          },
          observedCalled: false,
          fromQueue,
          isPeer,
          clientId: item.clientId,
        };
      }
      if (!this.peerCollabEnabled()) {
        return {
          detail: {
            kind: 'rejected',
            reason: 'STEER_REJECTED',
            message: 'Orca peer collaboration is disabled',
          },
          observedCalled: false,
          fromQueue,
          isPeer,
          clientId: item.clientId,
        };
      }
      if (existingQueued && this.orcaBatchDispatch.has(existingQueued)) {
        return {
          detail: { kind: 'fallback', reason: 'INPUT_BOUNDARY_BUSY' },
          observedCalled: false,
          fromQueue,
          isPeer,
          clientId: item.clientId,
        };
      }
    } else if (!fromQueue && state.settledUncertainPeerClientIds.has(item.clientId)) {
      return {
        detail: { kind: 'steered' },
        observedCalled: false,
        fromQueue,
        isPeer,
        clientId: item.clientId,
      };
    }
    if (!fromQueue && this.isPendingSessionInputExpired(item)) {
      return {
        detail: { kind: 'fallback', reason: 'STEER_NOT_INSERTED' },
        observedCalled: false,
        fromQueue,
        isPeer,
        clientId: item.clientId,
      };
    }
    const generation = state.generation;
    if (!this.deps.isTurnRunning(sessionId)) {
      return {
        detail: { kind: 'fallback', reason: 'NO_ACTIVE_TURN' },
        observedCalled: false,
        fromQueue,
        isPeer,
        clientId: item.clientId,
      };
    }
    if (isPeer && this.deps.supportsSameTurnSteer?.(sessionId) === false) {
      return {
        detail: { kind: 'fallback', reason: 'STEER_UNSUPPORTED' },
        observedCalled: false,
        fromQueue,
        isPeer,
        clientId: item.clientId,
      };
    }
    if (
      this.deps.getTurnSessionIdentity?.(sessionId) !== expectedTurn.session ||
      this.deps.getTurnGeneration?.(sessionId) !== expectedTurn.turnGeneration ||
      this.isControlSteerBlocked(sessionId, state, item, { fromQueue, ownSteer: false })
    ) {
      return {
        detail: {
          kind: 'fallback',
          reason: this.deps.isTurnRunning(sessionId) ? 'INPUT_BOUNDARY_BUSY' : 'NO_ACTIVE_TURN',
        },
        observedCalled: false,
        fromQueue,
        isPeer,
        clientId: item.clientId,
      };
    }

    if (isPeer && this.isInFlightPeerSteer(sessionId, item.clientId)) {
      return {
        detail: { kind: 'fallback', reason: 'INPUT_BOUNDARY_BUSY' },
        observedCalled: false,
        fromQueue,
        isPeer,
        clientId: item.clientId,
      };
    }

    const initialBoundaryGeneration = state.generation;
    const initialBoundarySignal = this.getInputAbortSignal(sessionId, initialBoundaryGeneration);
    let effectiveItem = item;
    let observed: SteerObservation & { accepted: boolean };
    if (isPeer) {
      this.markInFlightPeerSteer(sessionId, item);
    }
    try {
      if (isPeer && this.deps.validatePeerDequeue) {
        let verdict: { action: 'allow'; updatedText?: string } | { action: 'discard'; reason: string } | { action: 'defer'; reason: string };
        try {
          verdict = await this.deps.validatePeerDequeue(sessionId, effectiveItem, 'steer');
        } catch {
          verdict = { action: 'defer', reason: 'STORAGE_UNAVAILABLE' };
        }
        if (verdict.action === 'discard') {
          if (fromQueue) {
            const latestState = this.getState(sessionId);
            const idx = latestState.pendingQueue.findIndex((queued) => queued.clientId === effectiveItem.clientId);
            if (idx >= 0) {
              const [removed] = latestState.pendingQueue.splice(idx, 1);
              if (removed) this.discardQueuedMessage(sessionId, removed);
              this.emit(sessionId);
            }
          }
          return {
            detail: { kind: 'rejected', reason: 'STEER_REJECTED', message: verdict.reason },
            observedCalled: false,
            fromQueue,
            isPeer,
            clientId: effectiveItem.clientId,
          };
        }
        if (verdict.action === 'defer') {
          return {
            detail: { kind: 'fallback', reason: 'INPUT_BOUNDARY_BUSY' },
            observedCalled: false,
            fromQueue,
            isPeer,
            clientId: effectiveItem.clientId,
          };
        }
        if (
          verdict.updatedText !== undefined
          && verdict.updatedText !== (effectiveItem.origin?.kind === 'orca' ? effectiveItem.origin.displayText : undefined)
        ) {
          const rebuilt = rebuildQueuedOrcaPeerMessage(effectiveItem, verdict.updatedText);
          this.preserveCodexAccountReadRetry(effectiveItem, rebuilt);
          effectiveItem = rebuilt;
          if (fromQueue) {
            const latestState = this.getState(sessionId);
            const idx = latestState.pendingQueue.findIndex((queued) => queued.clientId === effectiveItem.clientId);
            if (idx >= 0) latestState.pendingQueue[idx] = effectiveItem;
          }
        }
        const postValidateState = this.getState(sessionId);
        if (
          postValidateState !== state
          || postValidateState.generation !== initialBoundaryGeneration
          || initialBoundarySignal.aborted
          || this.deps.getTurnSessionIdentity?.(sessionId) !== expectedTurn.session
          || this.deps.getTurnGeneration?.(sessionId) !== expectedTurn.turnGeneration
          || this.isControlSteerBlocked(sessionId, postValidateState, effectiveItem, { fromQueue, ownSteer: false })
        ) {
          void Promise.resolve(this.deps.onPeerDeliveryNotHandedOff?.(sessionId, effectiveItem)).catch(() => undefined);
          return {
            detail: {
              kind: 'fallback',
              reason: this.deps.isTurnRunning(sessionId) ? 'INPUT_BOUNDARY_BUSY' : 'NO_ACTIVE_TURN',
            },
            observedCalled: false,
            fromQueue,
            isPeer,
            clientId: effectiveItem.clientId,
          };
        }
      }

      observed = await this.steerObserved(sessionId, effectiveItem, {
        fallbackToTurn: false,
        removeFromQueue: fromQueue,
        controlInput: { fromQueue, touchUserSend: !fromQueue && target.touchUserSend },
        expectedTurnSession: expectedTurn.session,
        expectedTurnGeneration: expectedTurn.turnGeneration,
        beforeMutation: expectedTurn.beforeMutation,
      });
    } finally {
      if (isPeer) {
        this.clearInFlightPeerSteer(sessionId, item);
      }
    }
    if (observed.providerAccepted) {
      return { detail: { kind: 'steered' }, observedCalled: true, fromQueue, isPeer, clientId: item.clientId };
    }
    if (observed.policyBlocked || observed.failureReason === 'STEER_REJECTED') {
      return {
        detail: {
          kind: 'rejected',
          reason: 'STEER_REJECTED',
          message: observed.failureMessage ?? 'Message was blocked by input screening.',
        },
        observedCalled: true,
        fromQueue,
        isPeer,
        clientId: item.clientId,
      };
    }
    if (observed.uncertainIsolated || this.hasUncertainPeerSteerItem(sessionId, item.clientId)) {
      if (this.deps.awaitQueuePersistence) {
        await this.deps.awaitQueuePersistence(sessionId);
      }
      return {
        detail: { kind: 'uncertain', reason: 'STEER_UNCERTAIN', isolated: true },
        observedCalled: true,
        fromQueue,
        isPeer,
        clientId: item.clientId,
      };
    }
    if (
      observed.failureReason === 'STEER_UNCERTAIN'
      || (this.hasPendingQueueItem(sessionId, item.clientId) && this.isPausedForUncertainDelivery(sessionId))
    ) {
      if (requiresOrcaReportPersistence(item) && item.durableDelivery) {
        if (!this.deps.awaitQueuePersistence) throw new Error('Durable input is unavailable');
        await this.deps.awaitQueuePersistence(sessionId);
        if (this.states.get(sessionId) !== state || state.generation !== generation
          || !this.hasPendingQueueItem(sessionId, item.clientId)) throw new Error('Durable input was cancelled');
      }
      return {
        detail: { kind: 'uncertain', reason: 'STEER_UNCERTAIN', isolated: false },
        observedCalled: true,
        fromQueue,
        isPeer,
        clientId: item.clientId,
      };
    }
    if (
      observed.failureReason === 'NO_ACTIVE_TURN'
      || observed.failureReason === 'STEER_UNSUPPORTED'
      || observed.failureReason === 'INPUT_BOUNDARY_BUSY'
      || observed.failureReason === 'STEER_NOT_INSERTED'
    ) {
      return {
        detail: { kind: 'fallback', reason: observed.failureReason },
        observedCalled: true,
        fromQueue,
        isPeer,
        clientId: item.clientId,
      };
    }
    if (!this.hasPendingQueueItem(sessionId, item.clientId)) {
      return {
        detail: {
          kind: 'fallback',
          reason: this.deps.isTurnRunning(sessionId) ? 'INPUT_BOUNDARY_BUSY' : 'NO_ACTIVE_TURN',
        },
        observedCalled: true,
        fromQueue,
        isPeer,
        clientId: item.clientId,
      };
    }
    if (requiresOrcaReportPersistence(item) && item.durableDelivery) {
      if (!this.deps.awaitQueuePersistence) throw new Error('Durable input is unavailable');
      await this.deps.awaitQueuePersistence(sessionId);
      if (this.states.get(sessionId) !== state || state.generation !== generation
        || !this.hasPendingQueueItem(sessionId, item.clientId)) throw new Error('Durable input was cancelled');
    }
    return {
      detail: {
        kind: 'fallback',
        reason: this.deps.isTurnRunning(sessionId) ? 'INPUT_BOUNDARY_BUSY' : 'NO_ACTIVE_TURN',
      },
      observedCalled: true,
      fromQueue,
      isPeer,
      clientId: item.clientId,
    };
  }

  private isControlSteerBlocked(
    sessionId: string,
    state: SessionInputState,
    item: AgentInputQueuedMessage,
    opts: { fromQueue: boolean; ownSteer: boolean },
  ): boolean {
    const clientId = item.clientId;
    return (
      !this.isQueueRestored(sessionId) ||
      Boolean(item.origin?.kind === 'orca' && requiresOrcaReportPersistence(item) && state.orcaReportsStopped) ||
      !this.deps.isTurnRunning(sessionId) ||
      state.queuePaused || state.queueAbortPending || state.abortBoundaryToken !== null ||
      state.queueInteractionLocks.length > 0 ||
      state.steeringQueueClientIds.some((id) => !opts.ownSteer || id !== clientId) ||
      state.recovery !== null || state.pendingExternalTerminalDone ||
      this.deps.hasPendingInteraction(sessionId) ||
      this.deps.hasPendingCredentialSwitch?.(sessionId) === true ||
      (state.activeTurn !== null && !isActiveTurnDispatched(state.activeTurn)) ||
      (opts.fromQueue &&
        (this.isQueueItemEditLocked(state, clientId) ||
          this.isQueueRowProtectedFromSteer(state, clientId) ||
          !state.pendingQueue.some((queued) => queued.clientId === clientId)))
    );
  }

  async steer(
    sessionId: string,
    item: AgentInputQueuedMessage,
    opts?: SteerOptions,
  ): Promise<boolean> {
    return this.resumeDrainAfterSteer(sessionId, async () =>
      (await this.steerObserved(sessionId, item, opts)).accepted);
  }

  private async resumeDrainAfterSteer<T>(sessionId: string, steer: () => Promise<T>): Promise<T> {
    const recovery = this.states.get(sessionId)?.recovery ?? null;
    const runtime = this.deps.getTurnSessionIdentity?.(sessionId);
    try {
      return await steer();
    } finally {
      const state = this.states.get(sessionId);
      if (state?.steerBlockedDrainContext && state.steeringQueueClientIds.length === 0 && !this.hasInFlightPeerSteer(sessionId)) {
        if (recovery !== null) state.steerBlockedDrainContext = null;
        else setTimeout(() => this.resumeSteerBlockedDrain(sessionId, state, runtime), 0);
      }
    }
  }

  private resumeSteerBlockedDrain(sessionId: string, state: SessionInputState, runtime: object | null | undefined): void {
    const runInContext = state.steerBlockedDrainContext;
    if (
      this.states.get(sessionId) !== state
      || !runInContext
      || state.steeringQueueClientIds.length > 0
      || this.hasInFlightPeerSteer(sessionId)
    ) return;
    state.steerBlockedDrainContext = null;
    if (state.activeTurn !== null || state.recovery !== null
      || this.deps.getTurnSessionIdentity?.(sessionId) !== runtime) return;
    runInContext(() => this.scheduleDrain(sessionId, 'steer-not-delivered'));
  }

  private async steerObserved(
    sessionId: string,
    item: AgentInputQueuedMessage,
    opts: SteerOptions | undefined,
  ): Promise<SteerObservation & { accepted: boolean }> {
    const observation: SteerObservation = { providerAccepted: null, policyBlocked: false, attempted: false };
    const entryState = this.states.get(sessionId);
    const storedQueueItem = opts?.removeFromQueue
      ? entryState?.pendingQueue.find((queued) => queued.clientId === item.clientId)
      : undefined;
    if (opts?.removeFromQueue === true) {
      if (!storedQueueItem && (isOrcaPeerDeliveryItem(item) || Boolean(item.orcaPeerDelivery))) {
        return { ...observation, accepted: false };
      }
      if (
        entryState
        && storedQueueItem
        && (this.isQueueItemEditLocked(entryState, storedQueueItem.clientId)
          || this.isQueueRowProtectedFromSteer(entryState, storedQueueItem.clientId))
      ) {
        return { ...observation, accepted: false };
      }
    }
    const peerSteerGuardItem =
      storedQueueItem && isOrcaPeerDeliveryItem(storedQueueItem)
        ? storedQueueItem
        : isOrcaPeerDeliveryItem(item)
          ? item
          : null;
    if (
      !opts?.controlInput
      && peerSteerGuardItem
      && this.isInFlightPeerSteer(sessionId, peerSteerGuardItem.clientId)
    ) {
      return { ...observation, accepted: false };
    }
    if (peerSteerGuardItem) {
      this.markInFlightPeerSteer(sessionId, peerSteerGuardItem);
    }
    try {
      let accepted: boolean;
      try {
        accepted = await this.steerWithinBoundary(sessionId, item, opts, observation);
      } catch (error) {
        observation.releaseUnsent?.();
        throw error;
      } finally {
        observation.finishAcceptance?.();
      }
      if (observation.providerAccepted) {
        await this.notifySteerAccepted(sessionId, observation.providerAccepted);
      }
      return { ...observation, accepted };
    } finally {
      if (peerSteerGuardItem) {
        this.clearInFlightPeerSteer(sessionId, peerSteerGuardItem);
      }
    }
  }

  private async notifySteerAccepted(
    sessionId: string,
    item: AgentInputQueuedMessage,
  ): Promise<void> {
    try {
      await this.deps.onSteerAccepted?.(sessionId, item);
    } catch (err) {
      log.warn('steer accepted hook failed', {
        sessionId,
        clientId: item.clientId,
        error: errorMessage(err),
      });
    }
  }

  private async steerWithinBoundary(
    sessionId: string,
    item: AgentInputQueuedMessage,
    opts: SteerOptions | undefined,
    observation: SteerObservation,
  ): Promise<boolean> {
    const matchesExpectedTurn = () =>
      (opts?.expectedTurnSession === undefined ||
        this.deps.getTurnSessionIdentity?.(sessionId) === opts.expectedTurnSession) &&
      (opts?.expectedTurnGeneration === undefined ||
        this.deps.getTurnGeneration?.(sessionId) === opts.expectedTurnGeneration);
    if (!matchesExpectedTurn()) return false;
    const sharedTask = getDeviceLinkInvokeContext()?.sharedTask;
    assertSharedTaskQueueMutation(sharedTask, sessionId, 'input.send');
    const state = this.getState(sessionId);
    const initialBoundaryGeneration = state.generation;
    const initialBoundarySignal = this.getInputAbortSignal(sessionId, initialBoundaryGeneration);
    if (opts?.removeFromQueue && this.isQueueItemEditLocked(state, item.clientId)) return false;
    if (opts?.removeFromQueue === true && this.isQueueRowProtectedFromSteer(state, item.clientId)) {
      log.info('steer refused: queued message is unavailable for steering', {
        sessionId,
        clientId: item.clientId,
      });
      return false;
    }
    const steerClearBoundaryMs = state.clearBoundaryMs;
    let itemAlreadyOwnedByHost = false;
    const storedItem = opts?.removeFromQueue
      ? state.pendingQueue.find((queued) => queued.clientId === item.clientId)
      : undefined;
    const steersStoredQueueItem = storedItem !== undefined;
    let queuedSteerItem = storedItem;
    if (opts?.removeFromQueue) {
      if (sharedTask) assertSharedTaskQueueMutation(sharedTask, sessionId, 'input.edit', storedItem);
      if (storedItem) {
        const incomingContexts = item.trustedSessionReferenceContexts;
        const storedRefs = storedItem.sessionRefs ?? [];
        const incomingRefs = item.sessionRefs ?? [];
        const sameRefs =
          storedRefs.length === incomingRefs.length &&
          storedRefs.every((ref, index) => {
            const incoming = incomingRefs[index];
            return (
              incoming !== undefined &&
              ref.sessionId === incoming.sessionId &&
              ref.messageClientId === incoming.messageClientId &&
              ref.deviceId === incoming.deviceId
            );
          });
        const canRestoreSnapshot =
          storedItem.sessionReferencesRequireTrustedSnapshot === true &&
          incomingContexts !== undefined &&
          incomingContexts.length > 0 &&
          sameRefs &&
          storedItem.text === item.text;
        item = canRestoreSnapshot
          ? { ...storedItem, trustedSessionReferenceContexts: incomingContexts }
          : storedItem;
        if (canRestoreSnapshot && this.freshSessionInputs.has(storedItem)) this.freshSessionInputs.add(item);
        itemAlreadyOwnedByHost =
          typeof item.hostAcceptedAtMs === 'number' && Number.isFinite(item.hostAcceptedAtMs);
      }
    }
    if (item.botTaskCoordination) return false;
    if (state.steeringQueueClientIds.includes(item.clientId)) {
      log.info('steer ignored: duplicate in-flight clientId (control-side resend)', {
        sessionId,
        clientId: item.clientId,
      });
      return true;
    }
    if (steersStoredQueueItem && this.expirePendingSessionInput(sessionId, item)) return false;
    if (!steersStoredQueueItem && this.isDuplicateEnqueueClientId(sessionId, state, item.clientId, { ignoreInFlightPeerSteer: true })) {
      const existing = state.pendingQueue.find((queued) => queued.clientId === item.clientId);
      if (isUncertainIsolatedQueueItem(existing) || this.hasUncertainPeerDeliveryRecovery(sessionId, item.clientId)) {
        observation.failureReason = 'STEER_UNCERTAIN';
        observation.uncertainIsolated = true;
        return false;
      }
      log.info('steer ignored: duplicate clientId (control-side resend)', {
        sessionId,
        clientId: item.clientId,
      });
      return true;
    }
    if (
      steersStoredQueueItem
      && item.orcaPeerDelivery?.reclaimedUnconsumedSteer
      && item.orcaPeerDelivery.reclaimedSteerUuid
    ) {
      const initialSteerGeneration = state.generation;
      if (state.pendingSteerRetractions.length > 0) {
        await Promise.allSettled([...state.pendingSteerRetractions]);
      }
      try {
        await this.finishSteerRetraction(sessionId, item);
      } catch (err) {
        log.warn('steer deferred: pending steer retraction failed', {
          sessionId,
          clientId: item.clientId,
          error: errorMessage(err),
        });
        return false;
      }
      const afterRetract = this.getState(sessionId);
      if (
        afterRetract.generation !== initialSteerGeneration
        || !afterRetract.pendingQueue.some((queued) => queued.clientId === item.clientId)
      ) {
        return false;
      }
    }
    if (!steersStoredQueueItem && isOrcaPeerDeliveryItem(item)) {
      const receiptState = await this.probePeerDeliveryReceipt(sessionId, item.clientId);
      if (receiptState === 'accepted') {
        state.settledUncertainPeerClientIds.add(item.clientId);
        return true;
      }
      if (receiptState === 'merged' || receiptState === 'removed' || receiptState === 'read-error') {
        observation.policyBlocked = true;
        observation.failureReason = 'STEER_REJECTED';
        observation.failureMessage = receiptState === 'merged'
          ? 'Peer message was already merged into another queued message'
          : receiptState === 'removed'
            ? 'Peer message was already removed'
            : 'Peer delivery receipt check unavailable';
        return false;
      }
      if (!this.peerCollabEnabled()) {
        observation.policyBlocked = true;
        observation.failureReason = 'STEER_REJECTED';
        observation.failureMessage = 'Orca peer collaboration is disabled';
        return false;
      }
    }
    if (!opts?.controlInput && isOrcaPeerDeliveryItem(item) && this.deps.validatePeerDequeue) {
      let verdict: { action: 'allow'; updatedText?: string } | { action: 'discard'; reason: string } | { action: 'defer'; reason: string };
      try {
        verdict = await this.deps.validatePeerDequeue(sessionId, item, 'steer');
      } catch {
        verdict = { action: 'defer', reason: 'STORAGE_UNAVAILABLE' };
      }
      if (verdict.action === 'discard') {
        if (steersStoredQueueItem) {
          const latestState = this.getState(sessionId);
          const idx = latestState.pendingQueue.findIndex((queued) => queued.clientId === item.clientId);
          if (idx >= 0) {
            const [removed] = latestState.pendingQueue.splice(idx, 1);
            if (removed) this.discardQueuedMessage(sessionId, removed);
            this.emit(sessionId);
          }
        }
        observation.policyBlocked = true;
        observation.failureReason = 'STEER_REJECTED';
        observation.failureMessage = verdict.reason;
        return false;
      }
      if (verdict.action === 'defer') {
        return false;
      }
      if (
        verdict.updatedText !== undefined
        && verdict.updatedText !== (item.origin?.kind === 'orca' ? item.origin.displayText : undefined)
      ) {
        const rebuilt = rebuildQueuedOrcaPeerMessage(item, verdict.updatedText);
        this.preserveCodexAccountReadRetry(item, rebuilt);
        item = rebuilt;
        if (steersStoredQueueItem) {
          const latestState = this.getState(sessionId);
          const idx = latestState.pendingQueue.findIndex((queued) => queued.clientId === item.clientId);
          if (idx >= 0) {
            latestState.pendingQueue[idx] = item;
            queuedSteerItem = item;
          }
        }
      }
    }
    if (!itemAlreadyOwnedByHost) item = stampHostAcceptedAt(item, steerClearBoundaryMs);
    const notifyEarlyPeerSteerBailout = () => {
      if (isOrcaPeerDeliveryItem(item)) {
        void Promise.resolve(this.deps.onPeerDeliveryNotHandedOff?.(sessionId, item)).catch(() => undefined);
      }
    };
    const latestBoundaryState = this.getState(sessionId);
    if (
      latestBoundaryState !== state
      || latestBoundaryState.generation !== initialBoundaryGeneration
      || initialBoundarySignal.aborted
      || !matchesExpectedTurn()
      || (opts?.removeFromQueue === true && (
        this.isQueueItemEditLocked(latestBoundaryState, item.clientId)
        || this.isQueueRowProtectedFromSteer(latestBoundaryState, item.clientId)
        || (steersStoredQueueItem && !latestBoundaryState.pendingQueue.some((queued) => queued.clientId === item.clientId))
      ))
    ) {
      notifyEarlyPeerSteerBailout();
      return false;
    }
    if (
      state.steeringQueueClientIds.length > 0 ||
      state.queueAbortPending ||
      state.queueInteractionLocks.length > 0
    ) {
      log.warn('steer rejected: session input boundary is locked', {
        sessionId,
        clientId: item.clientId,
        inFlightClientIds: [...state.steeringQueueClientIds],
        queueAbortPending: state.queueAbortPending,
        interactionLockIds: [...state.queueInteractionLocks],
      });
      notifyEarlyPeerSteerBailout();
      return false;
    }

    if (!isSchedulerOriginItem(item)) {
      this.cancelPreparedAutoResume(sessionId, state);
    }

    if (opts?.touchUserSend) state.orcaReportsStopped = false;

    if (!this.isTurnSteerable(sessionId, state)) {
      if (opts?.fallbackToTurn === false) {
        notifyEarlyPeerSteerBailout();
        return false;
      }
      this.fallbackPreparedAsTurn(sessionId, item, opts?.removeFromQueue === true);
      if (opts?.touchUserSend) this.touchUserSend(sessionId);
      return true;
    }

    if (this.deps.supportsSameTurnSteer?.(sessionId) === false) {
      if (opts?.fallbackToTurn === false) {
        notifyEarlyPeerSteerBailout();
        return false;
      }
      log.info('steer unsupported by engine; queued for after this turn', { sessionId, clientId: item.clientId });
      this.fallbackPreparedAsTurn(sessionId, item, opts?.removeFromQueue === true);
      if (opts?.touchUserSend) this.touchUserSend(sessionId);
      return true;
    }

    const messageUuid = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    const steerGeneration = state.generation;
    const steerRequestToken = this.beginSteerRequest(sessionId, item.clientId);
    let markedInFlightPeerSteer = false;
    const finishSteerRequest = (result: boolean): boolean => {
      if (markedInFlightPeerSteer) {
        markedInFlightPeerSteer = false;
        this.clearInFlightPeerSteer(sessionId, item);
      }
      this.settleSteerRequest(sessionId, item.clientId, steerRequestToken);
      if (!result && !observation.uncertainIsolated && isOrcaPeerDeliveryItem(item)) {
        void Promise.resolve(this.deps.onPeerDeliveryNotHandedOff?.(sessionId, item)).catch(() => undefined);
      }
      return result;
    };
    const steerOwnerTurn = state.activeTurn;
    const steerContinuationOwnerClientId = state.activeTurn?.continuationOwnerClientId ?? null;
    const steerVendorTurnGeneration = this.deps.getTurnGeneration?.(sessionId) ?? null;
    const steerRuntime = this.deps.getTurnSessionIdentity?.(sessionId);
    this.clearErrorUnlessQueueHeadBlocked(state, item.clientId);
    if (!opts?.controlInput && (opts?.removeFromQueue === true || state.pendingQueue.length === 0)) {
      state.queuePaused = false;
      state.queuePausedByRestore = false;
    }
    if (!state.steeringQueueClientIds.includes(item.clientId)) {
      state.steeringQueueClientIds.push(item.clientId);
    }
    state.steeringRequestTokens.set(item.clientId, steerRequestToken);
    const peerSteerCorrelation: PeerSteerCorrelation | null = isOrcaPeerDeliveryItem(item)
      ? {
          messageUuid,
          sessionInstanceId: readSessionInstanceId(steerRuntime),
          turnGeneration: steerVendorTurnGeneration,
        }
      : null;
    if (peerSteerCorrelation) {
      state.inFlightPeerSteerCorrelations.set(item.clientId, peerSteerCorrelation);
    }
    if (!steersStoredQueueItem) {
      state.directSteeringItems = [
        ...state.directSteeringItems.filter((entry) => entry.clientId !== item.clientId),
        item,
      ];
    }
    const steerAbort = new AbortController();
    const inputBoundarySignal = this.getInputAbortSignal(sessionId, steerGeneration);
    if (steerOwnerTurn) {
      const priorSteeringClientId = steerOwnerTurn.pendingSteerAcceptance ? undefined : steerOwnerTurn.latestSteeringClientId;
      const acceptance = Promise.withResolvers<boolean>();
      steerOwnerTurn.latestSteeringClientId = item.clientId;
      steerOwnerTurn.pendingSteerAcceptance = acceptance.promise;
      observation.finishAcceptance = () => {
        if (steerOwnerTurn.pendingSteerAcceptance === acceptance.promise) {
          delete steerOwnerTurn.pendingSteerAcceptance;
          if (!observation.providerAccepted && this.states.get(sessionId)?.activeTurn === steerOwnerTurn
            && steerOwnerTurn.latestSteeringClientId === item.clientId) {
            if (priorSteeringClientId === undefined) delete steerOwnerTurn.latestSteeringClientId;
            else steerOwnerTurn.latestSteeringClientId = priorSteeringClientId;
          }
        }
        acceptance.resolve(!!observation.providerAccepted && !steerAbort.signal.aborted && !inputBoundarySignal.aborted
          && steerVendorTurnGeneration !== null && this.deps.getTurnGeneration?.(sessionId) === steerVendorTurnGeneration
          && this.deps.getTurnSessionIdentity?.(sessionId) === steerRuntime);
      };
    }
    let workerRecoverySource: ActiveTurn['workerRecoverySource'];
    let attemptedSteer = false;
    const consumeFreshness = () => {
      if (!attemptedSteer || !storedItem) return;
      this.freshSessionInputs.delete(storedItem);
      if (item !== storedItem) this.freshSessionInputs.delete(item);
    };
    this.registerSteerAbortController(sessionId, item.clientId, steerAbort);
    observation.releaseUnsent = () => {
      const latest = this.getState(sessionId);
      const markerStillPresent = this.clearSteeringMarker(latest, item.clientId, {
        generation: steerGeneration,
        token: steerRequestToken,
      });
      if (markerStillPresent) {
        this.clearDirectSteeringItem(latest, item.clientId);
      }
      this.clearSteerAbortController(sessionId, item.clientId, steerAbort);
      finishSteerRequest(false);
      if (markerStillPresent) this.emit(sessionId);
    };
    if (item.orcaReportDelivery) {
      item.orcaReportDelivery = { ...item.orcaReportDelivery, recoveryBlocked: true };
      this.restoredOrcaReports.delete(item);
    }
    this.emit(sessionId);

    if (!item.bypassGhostHooks && this.deps.screenUserMessage) {
      const verdict = await this.deps.screenUserMessage(sessionId, getAgentFacingText(item), item);
      const cur = this.getState(sessionId);
      const ownsCurrentRequest = this.isCurrentSteerRequest(
        cur,
        item.clientId,
        steerGeneration,
        steerRequestToken,
      );
      const rewriteIndex = queuedSteerItem && verdict.action === 'rewrite'
        ? cur.pendingQueue.indexOf(queuedSteerItem)
        : undefined;
      if (!ownsCurrentRequest || !matchesExpectedTurn() || rewriteIndex === -1) {
        if (
          ownsCurrentRequest &&
          this.clearSteeringMarker(cur, item.clientId, {
            generation: steerGeneration,
            token: steerRequestToken,
          })
        ) {
          this.clearDirectSteeringItem(cur, item.clientId);
          this.emit(sessionId);
        } else if (!ownsCurrentRequest) {
          const cleanedMaterialized = isOrcaPeerDeliveryItem(item)
            && this.removeMaterializedPeerSteer(sessionId, cur, item, messageUuid, {
              restoreQueuedIfPreserved: steersStoredQueueItem,
            });
          const requeued =
            !cleanedMaterialized &&
            this.maybeRequeueDirectSteerCancelledByStop(
              sessionId,
              cur,
              item,
              steerGeneration,
              steerClearBoundaryMs,
              steerRequestToken,
              opts,
              steersStoredQueueItem,
            );
          if (cleanedMaterialized || requeued) {
            this.emit(sessionId);
          }
        }
        this.clearSteerAbortController(sessionId, item.clientId, steerAbort);
        return finishSteerRequest(false);
      }
      if (verdict.action === 'block') {
        this.clearSteerAbortController(sessionId, item.clientId, steerAbort);
        this.clearSteeringMarker(cur, item.clientId, {
          generation: steerGeneration,
          token: steerRequestToken,
        });
        if (opts?.removeFromQueue) {
          cur.pendingQueue = cur.pendingQueue.filter((q) => q.clientId !== item.clientId);
          this.removePendingCompactWaitClientId(cur, item.clientId);
          cur.queueEditLocks.delete(item.clientId);
          if (cur.pendingQueue.length === 0) cur.queuePaused = false;
        }
        observation.policyBlocked = true;
        this.deps.onUserMessageBlocked?.(sessionId, item, verdict);
        this.notifyRejectedUserTurn(sessionId, item);
        this.discardQueuedMessage(sessionId, item);
        this.emit(sessionId);
        this.scheduleDrain(sessionId, 'steer-ghost-blocked');
        return finishSteerRequest(opts?.fallbackToTurn === false ? false : true);
      }
      if (verdict.action === 'rewrite') {
        const originalText = item.text;
        applyGhostMessageRewrite(sessionId, item, verdict.text);
        if (rewriteIndex !== undefined && item !== queuedSteerItem) {
          if (storedItem && this.restoredQueueItems.has(storedItem)) this.restoredQueueItems.add(item);
          cur.pendingQueue[rewriteIndex] = item;
        }
        this.deps.onUserMessageRewritten?.(sessionId, item, {
          ghostId: verdict.ghostId,
          ghostName: verdict.ghostName,
          text: verdict.text,
          originalText,
        });
        if (peerSteerCorrelation) {
          this.maybePersistQueueSnapshot(sessionId);
        }
      }
    }

    observation.releaseUnsent = undefined;
    let authorizationFailed = false;
    let revokedQueuedSteerCode: string | undefined;
    const handoffPhase: SteerHandoffPhaseTracker = {
      transactionEntered: false,
      engineHandoffEntered: false,
    };
    const beforeMutation = combineInputGuards(
      opts?.beforeMutation,
      hasTaskActionAuthorization() ? assertTaskActionCurrent : undefined,
    );
    const assertSteerAuthority = async () => {
      try {
        await beforeMutation?.();
      } catch (error) {
        authorizationFailed = true;
        throw error;
      }
    };
    try {
      if (requiresOrcaReportPersistence(item) && item.durableDelivery) {
        if (!this.deps.awaitQueuePersistence) throw new Error('Durable input is unavailable');
        await this.deps.awaitQueuePersistence(sessionId);
      }
      if (peerSteerCorrelation && this.deps.awaitQueuePersistence) {
        await this.deps.awaitQueuePersistence(sessionId);
      }
      const referenceContexts = await this.resolveReferenceContexts(item);
      const deliveryHint = item.toolsDisabled ? undefined : this.deps.sendToSessionHint?.(sessionId, 'live');
      const sendToSession = deliveryHint instanceof Promise ? await deliveryHint : deliveryHint;
      await assertSteerAuthority();
      this.deps.assertNewInputAccepted?.();
      const current = this.getState(sessionId);
      const deliveryRuntimeCurrent = !(deliveryHint instanceof Promise)
        || ((steerVendorTurnGeneration === null || this.deps.getTurnGeneration?.(sessionId) === steerVendorTurnGeneration)
          && (!steerRuntime || this.deps.getTurnSessionIdentity?.(sessionId) === steerRuntime));
      const controlBlocked = opts?.controlInput !== undefined && this.isControlSteerBlocked(
        sessionId, current, item, { fromQueue: opts.controlInput.fromQueue, ownSteer: true },
      );
      if (!matchesExpectedTurn() || !deliveryRuntimeCurrent || current.queueInteractionLocks.length > 0
        || current.queueAbortPending || inputBoundarySignal.aborted || steerAbort.signal.aborted
        || !this.isCurrentSteerRequest(current, item.clientId, steerGeneration, steerRequestToken)
        || controlBlocked
        || (opts?.removeFromQueue === true && (
          this.isQueueRowProtectedFromSteer(current, item.clientId)
          || this.isQueueItemEditLocked(current, item.clientId)
          || (steersStoredQueueItem && !current.pendingQueue.some((queued) => queued.clientId === item.clientId))
        ))) {
        if (controlBlocked) observation.controlBlockedBeforeDispatch = true;
        const latest = current;
        const clearedHere = this.clearSteeringMarker(latest, item.clientId, {
          generation: steerGeneration,
          token: steerRequestToken,
        });
        if (clearedHere) {
          this.clearDirectSteeringItem(latest, item.clientId);
        }
        const cleanedMaterialized =
          !clearedHere &&
          isOrcaPeerDeliveryItem(item) &&
          this.removeMaterializedPeerSteer(sessionId, latest, item, messageUuid, {
            restoreQueuedIfPreserved: steersStoredQueueItem,
          });
        const requeued =
          !cleanedMaterialized &&
          (steerAbort.signal.aborted || !clearedHere) &&
          this.maybeRequeueDirectSteerCancelledByStop(
            sessionId,
            latest,
            item,
            steerGeneration,
            steerClearBoundaryMs,
            steerRequestToken,
            opts,
            steersStoredQueueItem,
          );
        if (clearedHere || cleanedMaterialized || requeued) {
          this.emit(sessionId);
        }
        this.clearSteerAbortController(sessionId, item.clientId, steerAbort);
        return finishSteerRequest(false);
      }
      if (this.isPendingSessionInputExpired(item)) {
        this.clearSteeringMarker(current, item.clientId, {
          generation: steerGeneration,
          token: steerRequestToken,
        });
        this.clearSteerAbortController(sessionId, item.clientId, steerAbort);
        if (steersStoredQueueItem) {
          this.removeQueuedInput(sessionId, item.clientId, false, true);
        } else {
          this.clearDirectSteeringItem(current, item.clientId);
          this.emit(sessionId);
        }
        return finishSteerRequest(false);
      }
      item.persistedContent = attachSessionReferenceMetadata(
        item.persistedContent,
        referenceContexts,
      );
      const deliveryGuard = taskActionInputGuard(sessionId, item);
      const appSourceGuard = queuedAppMessageGuard(item);
      const appMessageGuard = combineInputGuards(
        appSourceGuard,
        steersStoredQueueItem && deliveryGuard ? async () => {
          try {
            await deliveryGuard();
          } catch (error) {
            revokedQueuedSteerCode ??= taskActionRevocationCode(error);
            throw error;
          }
        } : deliveryGuard,
        beforeMutation ? assertSteerAuthority : undefined,
      );
      const workerInputs = this.deps.workerInputs;
      if (workerInputs && steerVendorTurnGeneration !== null && steerRuntime &&
          this.deps.getTurnGeneration?.(sessionId) === steerVendorTurnGeneration &&
          this.deps.getTurnSessionIdentity?.(sessionId) === steerRuntime) {
        const previous = current.activeTurn;
        const receipt = this.directInputReceipts.get(steerRuntime);
        let workerSource: AgentInputQueuedMessage | null | undefined;
        if (previous) {
          if (previous.vendorTurnGeneration === steerVendorTurnGeneration && !previous.stopped) {
            const durableSource = previous.workerRecoverySource;
            workerSource = previous.persisted ? previous.item
              : durableSource?.runtime === steerRuntime && !durableSource.signal.aborted ? durableSource.item : null;
          }
        } else if (receipt && receipt.generation === steerVendorTurnGeneration && !receipt.signal.aborted) {
          workerSource = receipt.item;
        }
        if (workerSource && workerInputs.has(workerSource.createOpts)) {
          workerRecoverySource = {
            runtime: steerRuntime,
            item: workerSource,
            signal: inputBoundarySignal,
            recoveryAbandonment: current.workerRecoveryAbandonment,
          };
        }
      }
      const autoReviewComposerQuotes = typeof item.autoReviewUserText === 'string'
        && !item.sharedTaskAuthor && !item.sourcePlugin
        && !item.feishuGuestScope && !item.peerInbox
        && !item.channelGuestInput && !item.botTaskCoordination
        && (!item.origin || (item.origin as { kind?: unknown }).kind === 'desktop')
        ? extractAutoReviewComposerQuotes(item.persistedContent)
        : [];
      const taskReceiptContinuation = isSessionAgentRequestReceipt(item, sessionId);
      const steerMessage = buildMakerUserMessage(item, referenceContexts, {
        sendToSession,
        sessionRead: this.deps.sessionReadHint?.(sessionId, 'live'),
      });
      attemptedSteer = true;
      observation.attempted = true;
      if (isOrcaPeerDeliveryItem(item)) {
        markedInFlightPeerSteer = true;
        this.markInFlightPeerSteer(sessionId, item);
      }
      await this.deps.steerToAgent(sessionId, steerMessage, {
        [STEER_HANDOFF_PHASE]: handoffPhase,
        ...(opts?.beforeMutation ? { beforeProviderStart: async () => {
          try { await opts.beforeMutation!(); }
          catch (error) { authorizationFailed = true; throw error; }
        } } : {}),
        ...(appMessageGuard ? { [MCP_APP_MESSAGE_GUARD]: appMessageGuard } : {}),
        ...(item.sharedTaskAuthor ? { sharedTaskAuthor: item.sharedTaskAuthor } : {}),
        ...(item.feishuGuestScope ? { feishuGuestScope: item.feishuGuestScope } : {}),
        ...(item.peerInbox ? { peerInbox: item.peerInbox } : {}),
        ...(item.botTaskCoordination ? { botTaskCoordination: item.botTaskCoordination } : {}),
        ...(item.channelGuestInput ? { channelGuestInput: item.channelGuestInput } : {}),
        [ASYNC_QUESTION_ANSWER]: item.clientId.startsWith('question-reply:') ? true : undefined,
        [AUTO_REVIEW_SOURCE_CONTENT]: queuedAutoReviewText(item),
        ...(verifiedOwnerRequestText(item.autoReviewUserText) !== undefined ? {
          [AUTO_REVIEW_USER_INTENT]: verifiedOwnerRequestText(item.autoReviewUserText),
          [FORWARDED_REQUEST_RECEIPT]: item.autoReviewUserText,
        } : taskReceiptContinuation ? { [FORWARDED_REQUEST_RECEIPT]: item.autoReviewUserText } : {}),
        ...(item.autoReviewUserText && typeof item.autoReviewUserText === 'object'
          && (item.autoReviewUserText.kind === 'delegated-continuation' || taskReceiptContinuation)
          ? { [AUTO_REVIEW_DELEGATED_CONTINUATION]: true as const } : {}),
        ...(typeof item.autoReviewUserText !== 'object' && readAutoReviewUserText(item.persistedContent) === null
          && !hasVerifiedAutoReviewInput(item)
          ? { [AUTO_REVIEW_USER_INTENT]: queuedAutoReviewText(item) } : {}),
        ...(typeof item.persistedContent === 'string' ? { [REPLY_QUOTE_SOURCE_CONTENT]: item.persistedContent } : {}),
        ...(autoReviewComposerQuotes.length > 0 ? { [AUTO_REVIEW_COMPOSER_QUOTES]: autoReviewComposerQuotes } : {}),
        messageUuid,
        userName: item.userName,
        ...(item.toolsDisabled === true ? { toolsDisabled: true } : {}),
        signal: AbortSignal.any([inputBoundarySignal, steerAbort.signal]),
        expectedClearBoundaryMs: steerClearBoundaryMs,
        expectedInputGeneration: steerGeneration,
        ...(opts?.expectedTurnSession !== undefined
          ? { expectedTurnSession: opts.expectedTurnSession }
          : {}),
        ...(opts?.expectedTurnGeneration !== undefined
          ? { expectedTurnGeneration: opts.expectedTurnGeneration }
          : {}),
        ...(item.fromMobileClient ? { fromMobileClient: true } : {}),
        [DEVICE_INPUT_ORIGIN]: appSourceGuard || deliveryGuard ? 'unknown' : queuedDeviceInputOrigin(item),
        ...(item.uiLanguage ? { uiLanguage: item.uiLanguage } : {}),
        ...(item.classicalStyle ? { classicalStyle: item.classicalStyle } : {}),
        ...(item.voiceDictation === true ? {
          voiceDictation: true as const,
          onVoiceDictationNoteApplied: () => { this.voiceDictationNoteAppliedItems.add(item); },
        } : {}),
        ...(item.sourceDevice ? { sourceDevice: item.sourceDevice } : {}),
        [QUEUED_EXECUTION_SOURCE]: queuedExecutionSource(item),
        ...(!isHostGeneratedSteerItem(item) && item.sourcePlugin ? { sourcePlugin: item.sourcePlugin } : {}),
        ...(!isHostGeneratedSteerItem(item) && item.origin ? { sourceOrigin: item.origin } : {}),
      });
    } catch (err) {
      const latest = this.getState(sessionId);
      if (latest.generation !== steerGeneration) {
        this.clearSteerAbortController(sessionId, item.clientId, steerAbort);
        log.info('ignoring stale steer completion after input generation changed', {
          sessionId,
          clientId: item.clientId,
          steerGeneration,
          currentGeneration: latest.generation,
        });
        return finishSteerRequest(false);
      }
      const markerStillPresent = this.clearSteeringMarker(latest, item.clientId, {
        generation: steerGeneration,
        token: steerRequestToken,
      });
      this.clearSteerAbortController(sessionId, item.clientId, steerAbort);

      if (authorizationFailed) {
        if (markerStillPresent) this.clearDirectSteeringItem(latest, item.clientId);
        if (isOrcaPeerDeliveryItem(item)) {
          this.removeMaterializedPeerSteer(sessionId, latest, item, messageUuid, {
            restoreQueuedIfPreserved: false,
          });
        }
        this.emit(sessionId);
        finishSteerRequest(false);
        throw err;
      }

      const queuedSteerRevocation = revokedQueuedSteerCode ?? taskActionRevocationCode(err);
      const ownedQueuedRow = markerStillPresent && steersStoredQueueItem
        ? latest.pendingQueue.find((row) => row.clientId === item.clientId)
        : undefined;
      if (queuedSteerRevocation && ownedQueuedRow && ownedQueuedRow.text === item.text) {
        if (markerStillPresent) this.clearDirectSteeringItem(latest, item.clientId);
        latest.pendingQueue = latest.pendingQueue.filter((row) => row.clientId !== item.clientId);
        this.removePendingCompactWaitClientId(latest, item.clientId);
        latest.queueEditLocks.delete(item.clientId);
        if (latest.pendingQueue.length === 0) latest.queuePaused = false;
        observation.policyBlocked = true;
        log.info('discarding revoked queued steer before delivery', {
          sessionId, clientId: item.clientId, reason: queuedSteerRevocation, errorCode: queuedSteerRevocation,
        });
        this.notifyRejectedUserTurn(sessionId, item);
        this.discardQueuedMessage(sessionId, item);
        this.emit(sessionId);
        this.scheduleDrain(sessionId, 'queued-steer-revoked');
        this.deps.onQueueEmptied?.(sessionId);
        return finishSteerRequest(false);
      }

      const preEngineHandoff = !observation.attempted
        || (handoffPhase.transactionEntered && !handoffPhase.engineHandoffEntered);
      const peerFailureClass = isOrcaPeerDeliveryItem(item)
        ? classifySteerFailure(err, { preEngineHandoff })
        : null;
      if (peerFailureClass === 'rejected') {
        observation.policyBlocked = true;
        observation.failureReason = 'STEER_REJECTED';
        observation.failureMessage = steerRejectionMessage(err, { preEngineHandoff });
        if (markerStillPresent) this.clearDirectSteeringItem(latest, item.clientId);
        if (opts?.removeFromQueue) {
          latest.pendingQueue = latest.pendingQueue.filter((row) => row.clientId !== item.clientId);
          this.removePendingCompactWaitClientId(latest, item.clientId);
          latest.queueEditLocks.delete(item.clientId);
          if (latest.pendingQueue.length === 0) latest.queuePaused = false;
          this.notifyRejectedUserTurn(sessionId, item);
          this.discardQueuedMessage(sessionId, item);
          this.deps.onQueueEmptied?.(sessionId);
        } else {
          this.removeMaterializedPeerSteer(sessionId, latest, item, messageUuid, {
            restoreQueuedIfPreserved: false,
          });
        }
        this.emit(sessionId);
        this.scheduleDrain(sessionId, 'peer-steer-rejected');
        return finishSteerRequest(false);
      }

      if (peerFailureClass === 'stale-turn' || (peerFailureClass === null && isStaleTurnError(err))) {
        observation.failureReason = this.deps.isTurnRunning(sessionId)
          ? 'INPUT_BOUNDARY_BUSY'
          : 'NO_ACTIVE_TURN';
        if (markerStillPresent) {
          this.clearDirectSteeringItem(latest, item.clientId);
          this.emit(sessionId);
        } else if (
          isOrcaPeerDeliveryItem(item)
          && this.removeMaterializedPeerSteer(sessionId, latest, item, messageUuid, {
            restoreQueuedIfPreserved: steersStoredQueueItem,
          })
        ) {
          this.emit(sessionId);
        }
        return finishSteerRequest(false);
      }

      if (peerFailureClass === 'no-active-turn' || (peerFailureClass === null && isNoActiveTurnError(err))) {
        observation.failureReason = 'NO_ACTIVE_TURN';
        if (!markerStillPresent) {
          if (isOrcaPeerDeliveryItem(item)) {
            this.removeMaterializedPeerSteer(sessionId, latest, item, messageUuid, {
              restoreQueuedIfPreserved: steersStoredQueueItem,
            });
          }
          log.info('steer no-active-turn after marker cancelled (stop/close raced)', {
            sessionId,
            clientId: item.clientId,
          });
          this.emit(sessionId);
          return finishSteerRequest(false);
        }
        this.deps.reconcileTurnIdle?.(sessionId);
        if (this.deps.isTurnRunning(sessionId)) {
          this.clearDirectSteeringItem(latest, item.clientId);
          this.emit(sessionId);
          return finishSteerRequest(false);
        }
        if (latest.activeTurn && isActiveTurnDispatched(latest.activeTurn)) {
          log.warn('steer no-active-turn with dispatched activeTurn; synthesizing turn-done', {
            sessionId,
            staleClientId: latest.activeTurn.item?.clientId,
          });
          this.onTurnEvent(sessionId, 'done');
        }
        log.info('steer fallback to normal turn dispatch (no active turn)', {
          sessionId,
          clientId: item.clientId,
        });
        if (opts?.fallbackToTurn === false || latest.recovery?.kind === 'active-turn') {
          this.clearDirectSteeringItem(latest, item.clientId);
          this.emit(sessionId);
          return finishSteerRequest(false);
        }
        this.emit(sessionId);
        this.fallbackPreparedAsTurn(sessionId, item, opts?.removeFromQueue === true);
        if (opts?.touchUserSend) this.touchUserSend(sessionId);
        return finishSteerRequest(true);
      }

      consumeFreshness();
      if (peerFailureClass !== null) {
        if (peerFailureClass === 'unsupported') {
          observation.failureReason = 'STEER_UNSUPPORTED';
          if (markerStillPresent) {
            this.clearDirectSteeringItem(latest, item.clientId);
            this.emit(sessionId);
          } else if (
            this.removeMaterializedPeerSteer(sessionId, latest, item, messageUuid, {
              restoreQueuedIfPreserved: steersStoredQueueItem,
            })
          ) {
            this.emit(sessionId);
          }
          return finishSteerRequest(false);
        }
        if (peerFailureClass === 'not-inserted-queue-allowed') {
          observation.failureReason = 'STEER_NOT_INSERTED';
          if (markerStillPresent) {
            this.clearDirectSteeringItem(latest, item.clientId);
            this.emit(sessionId);
          } else if (
            this.removeMaterializedPeerSteer(sessionId, latest, item, messageUuid, {
              restoreQueuedIfPreserved: steersStoredQueueItem,
            })
          ) {
            this.emit(sessionId);
          }
          return finishSteerRequest(false);
        }
        const alreadyMaterialized = this.hasMaterializedPeerSteer(latest, item.clientId, messageUuid);
        const canIsolate =
          markerStillPresent ||
          alreadyMaterialized ||
          (latest.generation === steerGeneration &&
            (steerVendorTurnGeneration === null ||
              this.deps.getTurnGeneration?.(sessionId) === steerVendorTurnGeneration) &&
            this.isLatestSteerRequest(sessionId, item.clientId, steerRequestToken));
        if (canIsolate) {
          this.isolateUncertainPeerSteer(latest, item, {
            messageUuid,
            sessionInstanceId: readSessionInstanceId(steerRuntime),
            turnGeneration: steerVendorTurnGeneration,
          });
          observation.failureReason = 'STEER_UNCERTAIN';
          observation.uncertainIsolated = true;
          this.emit(sessionId);
          await Promise.resolve(this.deps.onPeerSteerUncertain?.(sessionId, item)).catch(() => undefined);
          this.scheduleDrain(sessionId, 'peer-steer-uncertain-isolated');
          return finishSteerRequest(false);
        }
      }
      log.warn('steer hard failure', {
        sessionId,
        clientId: item.clientId,
        markerStillPresent,
        error: errorMessage(err),
      });
      if (markerStillPresent) {
        const imagePromptRejected = err instanceof TurnDispatchRejectedError && err.diagnostic === 'acp-image-prompt-too-large';
        const imageRejected = imagePromptRejected || isImageInputUnsupportedError(err);
        const uncertain = !imageRejected && isSteerDeliveryUncertainError(err);
        const keepTurnFailure = latest.recovery?.kind === 'active-turn'
          && !imageRejected && !uncertain;
        if (!keepTurnFailure) {
          latest.error = imagePromptRejected ? `provider-rejected-before-dispatch: ${ACP_IMAGE_PROMPT_TOO_LARGE}` : errorMessage(err);
          clearErrorProjectionSignals(latest);
          latest.recovery = null;
        }
        if (imageRejected) {
          this.movePreparedItemToQueueFront(latest, item);
          this.movePendingCompactWaitClientIdToFront(latest, item.clientId);
          latest.recovery = { kind: 'queue-head', clientId: item.clientId };
          this.undispatchedQueueHeadRecoveries.add(latest.recovery);
        } else if (uncertain) {
          observation.failureReason = 'STEER_UNCERTAIN';
          this.retainUnconfirmedSteer(latest, item);
        }
      } else if (
        isSteerDeliveryUncertainError(err) &&
        latest.generation === steerGeneration &&
        (steerVendorTurnGeneration === null ||
          this.deps.getTurnGeneration?.(sessionId) === steerVendorTurnGeneration) &&
        this.isLatestSteerRequest(sessionId, item.clientId, steerRequestToken)
      ) {
        observation.failureReason = 'STEER_UNCERTAIN';
        this.retainUnconfirmedSteer(latest, item);
        log.warn('steer delivery uncertain after stop/close; materialized into paused queue', {
          sessionId,
          clientId: item.clientId,
        });
      } else if (
        steerAbort.signal.aborted &&
        this.maybeRequeueDirectSteerCancelledByStop(
          sessionId,
          latest,
          item,
          steerGeneration,
          steerClearBoundaryMs,
          steerRequestToken,
          opts,
          steersStoredQueueItem,
        )
      ) {
        log.info('direct steer cancelled before acceptance on stop; returned to paused queue', {
          sessionId,
          clientId: item.clientId,
        });
      }
      this.emit(sessionId);
      this.scheduleDrain(sessionId, 'steer-hard-failure');
      return finishSteerRequest(false);
    }
    consumeFreshness();
    observation.providerAccepted = item;
    const accepted = this.getState(sessionId);
    const ownsCurrentSteerMarker = this.isCurrentSteerRequest(
      accepted,
      item.clientId,
      steerGeneration,
      steerRequestToken,
    );
    const preservesWorkerRecovery = workerRecoverySource !== undefined &&
      this.hasMatchingWorkerRecovery(accepted, workerRecoverySource);
    const manuallyClaimedWorkerRecovery = workerRecoverySource !== undefined &&
      accepted.recovery?.kind === 'active-turn' &&
      accepted.recovery.item.clientId === workerRecoverySource.item.clientId &&
      this.manualRetryClaims.has(accepted.recovery);
    const abandonedWorkerRecovery = workerRecoverySource !== undefined &&
      workerRecoverySource.recoveryAbandonment !== accepted.workerRecoveryAbandonment;
    if (!ownsCurrentSteerMarker || preservesWorkerRecovery || manuallyClaimedWorkerRecovery || abandonedWorkerRecovery) {
      const releasedSteerMarker = this.clearSteeringMarker(accepted, item.clientId, {
        generation: steerGeneration, token: steerRequestToken,
      });
      this.clearSteerAbortController(sessionId, item.clientId, steerAbort);
      if (
        accepted.generation !== steerGeneration ||
        accepted.clearBoundaryMs !== steerClearBoundaryMs
      ) {
        log.info('steer accepted after session clear; preserving cleared replacement state', {
          sessionId,
          clientId: item.clientId,
          steerGeneration,
          currentGeneration: accepted.generation,
        });
        return finishSteerRequest(true);
      }

      this.clearDirectSteeringItem(accepted, item.clientId);
      this.rememberEnqueuedClientId(accepted, item.clientId);
      if (item.orcaPeerDelivery?.reclaimedUnconsumedSteer) {
        delete item.orcaPeerDelivery.reclaimedUnconsumedSteer;
        delete item.orcaPeerDelivery.reclaimedSteerUuid;
      }
      this.recordAcceptedSteer(
        accepted,
        messageUuid,
        item,
        steerGeneration,
        steerClearBoundaryMs,
        typeof steerVendorTurnGeneration === 'number' ? steerVendorTurnGeneration : null,
      );
      if (opts?.removeFromQueue && !isOrcaPeerDeliveryItem(item)) {
        accepted.pendingQueue = accepted.pendingQueue.filter(
          (queued) => queued.clientId !== item.clientId,
        );
        this.removePendingCompactWaitClientId(accepted, item.clientId);
        accepted.queueEditLocks.delete(item.clientId);
        if (accepted.pendingQueue.length === 0) accepted.queuePaused = false;
      }
      const detachedAcceptedTurn: ActiveTurn = {
        item,
        delivery: 'steer',
        messageUuid,
        createdAt,
        generation: steerGeneration,
        clearBoundaryMs: steerClearBoundaryMs,
        persisted: false,
        persisting: true,
        sendStarted: true,
        dispatchLifecycle: 'dispatched',
        pendingTerminalEvent: null,
        continuationOwnerClientId: null,
        vendorTurnGeneration:
          typeof steerVendorTurnGeneration === 'number' ? steerVendorTurnGeneration : null,
        workerRecoverySource,
      };
      const persisted = await this.persistAcceptedUserMessage(sessionId, detachedAcceptedTurn);
      if (persisted === 'persisted') this.recordPersistedSteerSend(sessionId, opts);
      if (isOrcaPeerDeliveryItem(item)) {
        const latestAccepted = this.getState(sessionId);
        if (
          latestAccepted.generation === steerGeneration
          && latestAccepted.clearBoundaryMs === steerClearBoundaryMs
        ) {
          if (persisted === 'persisted') {
            if (
              !this.removeMaterializedPeerSteer(sessionId, latestAccepted, item, messageUuid, {
                restoreQueuedIfPreserved: false,
                markSettled: true,
              })
              && opts?.removeFromQueue
            ) {
              latestAccepted.pendingQueue = latestAccepted.pendingQueue.filter(
                (queued) => queued.clientId !== item.clientId,
              );
              this.removePendingCompactWaitClientId(latestAccepted, item.clientId);
              latestAccepted.queueEditLocks.delete(item.clientId);
              if (latestAccepted.pendingQueue.length === 0) latestAccepted.queuePaused = false;
              latestAccepted.settledUncertainPeerClientIds.add(item.clientId);
            }
          } else if (persisted === 'failed') {
            this.isolateUncertainPeerSteer(latestAccepted, item, peerSteerCorrelation ?? undefined);
          } else if (latestAccepted.retractedSteerUuids.has(messageUuid)) {
            this.removeMaterializedPeerSteer(sessionId, latestAccepted, item, messageUuid, {
              restoreQueuedIfPreserved: false,
            });
          }
        }
      }
      log.info('steer accepted after marker cancellation; persisted without reopening boundary', {
        sessionId,
        clientId: item.clientId,
        persisted,
      });
      this.emit(sessionId);
      if ((preservesWorkerRecovery || manuallyClaimedWorkerRecovery || abandonedWorkerRecovery) && releasedSteerMarker) {
        this.scheduleDrain(sessionId, 'steer-persistence-settled');
      }
      return finishSteerRequest(true);
    }
    this.clearDirectSteeringItem(accepted, item.clientId);
    this.clearSteerAbortController(sessionId, item.clientId, steerAbort);
    this.rememberEnqueuedClientId(accepted, item.clientId);
    if (item.orcaPeerDelivery?.reclaimedUnconsumedSteer) {
      delete item.orcaPeerDelivery.reclaimedUnconsumedSteer;
      delete item.orcaPeerDelivery.reclaimedSteerUuid;
    }
    this.recordAcceptedSteer(
      accepted,
      messageUuid,
      item,
      steerGeneration,
      steerClearBoundaryMs,
      typeof steerVendorTurnGeneration === 'number' ? steerVendorTurnGeneration : null,
    );
    if (opts?.removeFromQueue) {
      accepted.pendingQueue = accepted.pendingQueue.filter((q) => q.clientId !== item.clientId);
      this.removePendingCompactWaitClientId(accepted, item.clientId);
      accepted.queueEditLocks.delete(item.clientId);
      if (accepted.pendingQueue.length === 0) accepted.queuePaused = false;
    }
    const priorError = accepted.error;
    const priorErrorReason = accepted.errorReason;
    const priorErrorInstanceId = accepted.errorInstanceId;
    const priorErrorPersistBinding = accepted.errorPersistBinding;
    const priorToolLoop = accepted.toolLoop;
    const priorOutputLimit = accepted.outputLimit;
    const priorActionRequired = accepted.actionRequired;
    const priorStickyError = accepted.stickyError;
    const priorRecovery = accepted.recovery;
    accepted.error = null;
    clearErrorProjectionSignals(accepted);
    accepted.stickyError = null;
    accepted.recovery = null;
    this.invalidateAbortBoundaryForNewTurn(accepted);
    const sameVendorTurn =
      steerVendorTurnGeneration !== null &&
      this.deps.getTurnGeneration?.(sessionId) === steerVendorTurnGeneration;
    if (sameVendorTurn && workerRecoverySource && !workerRecoverySource.signal.aborted &&
        this.deps.getTurnSessionIdentity?.(sessionId) === workerRecoverySource.runtime) {
      this.deps.workerInputs?.add(item.createOpts);
    } else {
      workerRecoverySource = undefined;
    }
    const priorDelivered = this.readDeliveredInputsBeforeSteer(
      sessionId,
      accepted,
      steerVendorTurnGeneration,
      steerRuntime,
    );
    const steeredInput = classifyDeliveredTurnInput(item, 'steer');
    const steerDispatchedInstanceId = readSessionInstanceId(
      steerRuntime ?? this.deps.getTurnSessionIdentity?.(sessionId),
    );
    accepted.activeTurn = {
      replyInputClientIds: sameVendorTurn
        ? this.getActiveInputClientIds(sessionId, steerVendorTurnGeneration ?? undefined) : undefined,
      deliveredInputs: priorDelivered ? [...priorDelivered.inputs, steeredInput] : [steeredInput],
      provenanceComplete: priorDelivered ? priorDelivered.provenanceComplete : false,
      item,
      delivery: 'steer',
      messageUuid,
      createdAt,
      generation: steerGeneration,
      clearBoundaryMs: steerClearBoundaryMs,
      persisted: false,
      persisting: true,
      sendStarted: true,
      dispatchLifecycle: 'dispatched',
      pendingTerminalEvent: null,
      continuationOwnerClientId: isUiContinuationItem(item)
        ? item.clientId
        : sameVendorTurn
          ? steerContinuationOwnerClientId
          : null,
      vendorTurnGeneration:
        typeof steerVendorTurnGeneration === 'number' ? steerVendorTurnGeneration : null,
      dispatchedInstanceId: steerDispatchedInstanceId,
      workerRecoverySource,
    };
    this.emit(sessionId);

    const persisted = await this.persistAcceptedUserMessage(sessionId, accepted.activeTurn);
    const settled = this.getState(sessionId);
    let peerIsolationMutated = false;
    if (
      isOrcaPeerDeliveryItem(item)
      && settled.generation === steerGeneration
      && settled.clearBoundaryMs === steerClearBoundaryMs
    ) {
      if (persisted === 'failed') {
        this.isolateUncertainPeerSteer(settled, item, peerSteerCorrelation ?? undefined);
        peerIsolationMutated = true;
      } else if (persisted === 'persisted') {
        peerIsolationMutated = this.removeMaterializedPeerSteer(sessionId, settled, item, messageUuid, {
          restoreQueuedIfPreserved: false,
          markSettled: true,
        });
      } else if (settled.retractedSteerUuids.has(messageUuid)) {
        peerIsolationMutated = this.removeMaterializedPeerSteer(sessionId, settled, item, messageUuid, {
          restoreQueuedIfPreserved: false,
        });
      }
    }
    let releasedSteerMarker = false;
    if (this.isCurrentSteerRequest(settled, item.clientId, steerGeneration, steerRequestToken)) {
      releasedSteerMarker = this.clearSteeringMarker(settled, item.clientId, {
        generation: steerGeneration,
        token: steerRequestToken,
      });
      if (releasedSteerMarker) {
        this.emit(sessionId);
      }
    } else if (peerIsolationMutated) {
      this.emit(sessionId);
    }
    if (persisted !== 'persisted') {
      if (releasedSteerMarker) this.scheduleDrain(sessionId, 'steer-persistence-settled');
      return finishSteerRequest(true);
    }
    this.recordPersistedSteerSend(sessionId, opts);
    const latest = this.getState(sessionId);
    if (
      latest.activeTurn?.item?.clientId === item.clientId &&
      latest.activeTurn.delivery === 'steer' &&
      !this.deps.isTurnRunning(sessionId)
    ) {
      const observedError = this.boundObservedTerminalError(sessionId, latest.activeTurn);
      const boundGeneration = latest.activeTurn.vendorTurnGeneration;
      const currentGeneration = this.deps.getTurnGeneration?.(sessionId);
      const boundGenerationSuperseded =
        typeof boundGeneration === 'number' &&
        typeof currentGeneration === 'number' &&
        currentGeneration !== boundGeneration;
      if (observedError) {
        latest.activeTurn.pendingTerminalEvent = {
          type: 'error',
          message: observedError.message,
          signals: observedError.signals,
        };
        this.settlePendingTerminalEventAfterPersist(sessionId, latest.activeTurn);
      } else if (boundGenerationSuperseded) {
        log.warn('steer idle short-circuit skipped; bound generation superseded', {
          sessionId,
          clientId: item.clientId,
          boundGeneration,
          currentGeneration,
        });
      } else {
      log.info('steer accepted but turn already settled; synthesizing closure', {
        sessionId,
        clientId: item.clientId,
      });
      latest.activeTurn = null;
      if (priorError || priorRecovery) {
        latest.error = priorError;
        latest.errorReason = priorErrorReason;
        latest.errorInstanceId = priorErrorInstanceId;
        latest.errorPersistBinding = priorErrorPersistBinding;
        latest.toolLoop = priorToolLoop;
        latest.outputLimit = priorOutputLimit;
        latest.actionRequired = priorActionRequired;
        latest.stickyError = priorStickyError;
        latest.recovery = priorRecovery;
      }
      this.emit(sessionId);
      }
    }
    if (accepted.pendingQueue.length > 0 || accepted.pendingCompacts.length > 0) {
      this.scheduleSessionRunningRetry(sessionId, 'steer-accepted');
    } else {
      this.clearSessionRunningRetry(accepted);
    }
    this.scheduleDrain(sessionId, 'steer-accepted');
    return finishSteerRequest(true);
  }

  stop(
    sessionId: string,
    opts?: { keepQueue?: boolean; pauseQueue?: boolean; resumeOnUserInput?: boolean; discardActiveInput?: boolean },
    lifecycle?: 'service-shutdown',
    abortSession = this.deps.abortSession,
  ): AgentInputProjection {
    const sharedTask = getDeviceLinkInvokeContext()?.sharedTask;
    assertSharedTaskQueueMutation(sharedTask, sessionId, 'agent.stop');
    if (sharedTask) opts = { ...opts, keepQueue: true };
    const state = this.getState(sessionId);
    for (const item of state.pendingQueue) this.explicitlyResumedUnverifiedCodex.delete(item);
    if (state.startupDispatch?.phase !== 'interrupted') delete state.startupDispatch;
    if (state.activeTurn) delete state.activeTurn.bypassQueuePause;
    this.revokeOwnerManualCompanionFailover(state);
    const preserveQueue = opts?.keepQueue === true;
    const stopPreservedQueue = preserveQueue && !opts?.discardActiveInput;
    state.lastStopPreservedQueue = stopPreservedQueue;
    state.lastStopPauseQueue = Boolean(preserveQueue && opts?.pauseQueue);
    const startupAdmissionInput = this.pendingStartupAdmissionInput(state);
    if (lifecycle !== 'service-shutdown') {
      this.blockAutomaticOrcaReports(state);
      if (state.activeTurn) {
        state.activeTurn.stoppedByUser = true;
        state.activeTurn.stopPreservedQueue = stopPreservedQueue;
        state.activeTurn.stopPauseResumeEpoch = state.lastStopPauseQueue ? state.queueResumeEpoch : undefined;
      }
    }
    this.supersedePendingAutoResumeRecoveries(sessionId);
    this.cancelRemoteStartupLease(state, { clearProjection: true });
    state.autoResumePending = null;
    this.cancelPreparedAutoResume(sessionId, state);
    if (state.activeTurn?.reconnectRecovery) state.activeTurn.stopped = true;
    this.cancelLiveQuotaRecovery(sessionId);
    const activeWorkerSteer = state.activeTurn?.workerRecoverySource && state.activeTurn.item;
    if (activeWorkerSteer) this.deps.workerInputs?.delete(activeWorkerSteer.createOpts);
    this.abortInputBoundary(sessionId);
    this.abortSteerTransactions(sessionId);
    this.lastDrainBlockedInfo.delete(sessionId);
    this.clearAbortReconcileRetry(state);
    this.clearCredentialSwitchWait(state);
    this.materializeInFlightPeerSteers(
      state,
      preserveQueue ? (opts?.pauseQueue ? 'keep-pause' : 'keep') : 'drop',
    );
    if (!preserveQueue) {
      this.clearSessionRunningRetry(state);
      const preservedUncertainPeers = state.pendingQueue.filter((item) => isUncertainIsolatedQueueItem(item));
      const droppedQueue = state.pendingQueue.filter((item) => !isUncertainIsolatedQueueItem(item));
      state.pendingQueue = preservedUncertainPeers;
      for (const item of droppedQueue) {
        if (item.origin?.kind === 'orca') {
          log.warn('dropping queued Orca message on stop', {
            sessionId,
            clientId: item.clientId,
            senderLabel: item.origin.senderLabel,
          });
        }
        this.discardQueuedMessage(sessionId, item);
        this.rememberQueueWithdrawal(state, item.clientId);
      }
      const droppedIds = new Set(droppedQueue.map((q) => q.clientId));
      state.recentEnqueuedClientIds = state.recentEnqueuedClientIds.filter(
        (id) => !droppedIds.has(id),
      );
      state.pendingCompacts = [];
      state.queueInteractionLocks = state.queueInteractionLocks.filter((lockId) =>
        state.interactionLocksPreservedOnStop.includes(lockId),
      );
      state.queueEditLocks.clear();
      state.pendingEdits.clear();
    } else {
      const droppedWakeups = state.pendingQueue.filter((q) => isRemoteExecBackgroundWakeupClientId(q.clientId));
      if (droppedWakeups.length > 0) {
        state.pendingQueue = state.pendingQueue.filter((q) => !isRemoteExecBackgroundWakeupClientId(q.clientId));
        const droppedIds = new Set(droppedWakeups.map((q) => q.clientId));
        state.recentEnqueuedClientIds = state.recentEnqueuedClientIds.filter((id) => !droppedIds.has(id));
        for (const item of droppedWakeups) {
          this.discardQueuedMessage(sessionId, item);
          this.rememberQueueWithdrawal(state, item.clientId);
        }
      }
      const queuedIds = new Set(state.pendingQueue.map((q) => q.clientId));
      for (const id of state.queueEditLocks.keys()) if (!queuedIds.has(id)) state.queueEditLocks.delete(id);
      for (const id of state.pendingEdits.keys()) if (!queuedIds.has(id)) state.pendingEdits.delete(id);
    }
    if (preserveQueue && startupAdmissionInput) this.notifyRejectedUserTurn(sessionId, startupAdmissionInput);
    state.error = null;
    clearErrorProjectionSignals(state);
    state.stickyError = null;
    state.usageLimitWait = null;
    state.networkRecoveryWait = null;
    state.providerGroupSwitchHold = null;
    state.recovery = null;
    this.cancelPreSendActiveTurn(sessionId, state, preserveQueue && !opts?.discardActiveInput);
    if (state.activeTurn && state.activeTurn.continuationOwnerClientId !== null) {
      state.activeTurn.continuationOwnerClientId = null;
    }
    const wasUserPaused = state.queuePaused && !state.queuePausedByRestore;
    const isServiceShutdown = lifecycle === 'service-shutdown';
    const shouldPause = Boolean(preserveQueue && opts?.pauseQueue && (
      state.pendingQueue.some((item) => !isUncertainIsolatedQueueItem(item))
      || (this.deps.loadQueueSnapshot && !this.restoredQueueSessions.has(sessionId))
    ));
    state.queuePaused = shouldPause;
    state.queuePausedByRestore = shouldPause && (
      opts?.resumeOnUserInput === true || (isServiceShutdown && !wasUserPaused)
    );
    for (const queued of state.pendingQueue) {
      this.pauseBypassInputs.delete(queued);
    }
    state.uncertainDeliveryClientId = null;
    state.queueAbortPending = shouldPause && this.isDispatchBoundaryBusy(sessionId, state);
    const abortBoundaryToken = Symbol('agent-input-abort-boundary');
    const abortBoundaryGeneration = state.generation;
    state.abortBoundaryToken = abortBoundaryToken;
    this.clearAllSteeringMarkers(state);
    state.queueExpanded = false;
    this.emit(sessionId);

    const stoppedTurn = state.activeTurn;
    if (stoppedTurn) stoppedTurn.stopFailed = false;
    const earlierStop = stoppedTurn?.stopOutcome;
    const stopOutcome = abortSession(sessionId).then(() => true, (err) => {
      log.warn('abortSession failed', { sessionId, error: errorMessage(err) });
      return earlierStop ?? false;
    });
    if (stoppedTurn) stoppedTurn.stopOutcome = stopOutcome;
    void stopOutcome
      .then((stopConfirmed) => {
        const current = this.states.get(sessionId);
        if (
          current !== state ||
          current.generation !== abortBoundaryGeneration ||
          current.abortBoundaryToken !== abortBoundaryToken
        ) {
          if (
            current === state &&
            current.generation === abortBoundaryGeneration &&
            current.abortBoundaryToken === null &&
            current.activeTurn !== null &&
            isActiveTurnDispatched(current.activeTurn)
          ) {
            this.scheduleDrainAfterExternalTurnSettles(sessionId, 'stale-abort-replacement');
          }
          log.info('ignoring stale abort completion', {
            sessionId,
            abortBoundaryGeneration,
            currentGeneration: current?.generation,
          });
          return;
        }
        if (stoppedTurn) stoppedTurn.stopFailed = !stopConfirmed;
        this.reconcileAbortBoundary(
          sessionId,
          state,
          abortBoundaryGeneration,
          abortBoundaryToken,
          'abort-promise',
        );
      });

    return this.getProjection(sessionId);
  }

  resume(sessionId: string, opts?: { approveUnverifiedCodexRetry?: boolean }): AgentInputProjection {
    assertSharedTaskQueueMutation(getDeviceLinkInvokeContext()?.sharedTask, sessionId, 'input.send');
    const state = this.getState(sessionId);
    const currentHead = this.drainQueueHead(sessionId, state) ?? state.pendingQueue[0];
    if (opts?.approveUnverifiedCodexRetry === false && state.queuePaused
      && this.isUnverifiedCodexAccountReadRetry(currentHead)) {
      return this.getProjection(sessionId);
    }
    state.orcaReportsStopped = false;
    const wasPaused = state.queuePaused;
    const recovery = state.recovery;
    const pausedQueueHeadRecoveryClientId =
      wasPaused &&
      recovery?.kind === 'queue-head' &&
      this.drainRowAtFront(sessionId, state, recovery.clientId)
        ? recovery.clientId
        : null;
    state.queueResumeEpoch += 1;
    state.queuePaused = false;
    state.queuePausedByRestore = false;
    state.lastStopPreservedQueue = false;
    state.lastStopPauseQueue = false;
    state.uncertainDeliveryClientId = null;
    if (pausedQueueHeadRecoveryClientId !== null) {
      state.error = null;
      clearErrorProjectionSignals(state);
      state.stickyError = null;
      state.recovery = null;
      log.info('paused queue resume resets queue-head recovery', {
        sessionId,
        clientId: pausedQueueHeadRecoveryClientId,
      });
      this.noteUserAction(sessionId);
    } else {
      this.clearErrorUnlessQueueHeadBlocked(state);
    }
    const resumedHead = this.drainQueueHead(sessionId, state) ?? state.pendingQueue[0];
    if (wasPaused && opts?.approveUnverifiedCodexRetry !== false
      && this.isUnverifiedCodexAccountReadRetry(resumedHead)) {
      this.explicitlyResumedUnverifiedCodex.add(resumedHead!);
    }
    const stall = this.getQueueStall(sessionId);
    if (stall?.reason === 'dispatch_blocked') {
      const head = this.drainQueueHead(sessionId, state);
      const refreshWait = head?.clientId === stall.queuedMessageId
        ? this.botCapabilityRefreshWaits.get(head)
        : undefined;
      if (refreshWait?.waiting && !refreshWait.timer) {
        refreshWait.waiting = false;
      }
    }
    this.emit(sessionId);
    this.scheduleDrain(sessionId, 'resume');
    this.scheduleExternalTurnRetryIfNeeded(sessionId, state, 'resume');
    return this.getProjection(sessionId);
  }

  hold(sessionId: string, clientId: string): AgentInputProjection {
    const state = this.getState(sessionId);
    const target = state.pendingQueue.find((item) => item.clientId === clientId);
    assertSharedTaskQueueMutation(
      getDeviceLinkInvokeContext()?.sharedTask,
      sessionId,
      'input.withdraw',
      target,
    );
    if (!target || target.held === true || !this.acceptsQueueHold(state, clientId)) {
      return this.getProjection(sessionId);
    }
    const previousDispatchHead = this.drainQueueHead(sessionId, state);
    target.held = true;
    this.pauseBypassInputs.delete(target);
    const nextDispatchHead = this.drainQueueHead(sessionId, state);
    this.reconcileDisplacedQueueHeadWaits(sessionId, state);
    this.emit(sessionId);
    this.scheduleDrain(
      sessionId,
      previousDispatchHead !== nextDispatchHead &&
        previousDispatchHead &&
        (this.botCapabilityRefreshWaits.has(previousDispatchHead) ||
          this.botRouteIdleWaits.has(previousDispatchHead))
        ? 'bot-capability-refresh-head-moved'
        : 'hold-set',
    );
    this.scheduleExternalTurnRetryIfNeeded(sessionId, state, 'hold-set');
    return this.getProjection(sessionId);
  }

  releaseHold(sessionId: string, clientId?: string): AgentInputProjection {
    const state = this.getState(sessionId);
    const target = clientId === undefined
      ? undefined
      : state.pendingQueue.find((item) => item.clientId === clientId);
    assertSharedTaskQueueMutation(getDeviceLinkInvokeContext()?.sharedTask, sessionId, 'input.withdraw', target);
    if (clientId !== undefined && target?.held !== true) return this.getProjection(sessionId);
    const previousDispatchHead = this.drainQueueHead(sessionId, state);
    let cleared = false;
    for (const item of target ? [target] : state.pendingQueue) {
      if (item.held !== true) continue;
      delete item.held;
      cleared = true;
    }
    if (!cleared) return this.getProjection(sessionId);
    const nextDispatchHead = this.drainQueueHead(sessionId, state);
    this.reconcileDisplacedQueueHeadWaits(sessionId, state);
    this.emit(sessionId);
    this.scheduleDrain(
      sessionId,
      previousDispatchHead !== nextDispatchHead &&
        previousDispatchHead &&
        (this.botCapabilityRefreshWaits.has(previousDispatchHead) ||
          this.botRouteIdleWaits.has(previousDispatchHead))
        ? 'bot-capability-refresh-head-moved'
        : 'hold-released',
    );
    this.scheduleExternalTurnRetryIfNeeded(sessionId, state, 'hold-released');
    return this.getProjection(sessionId);
  }

  private queueDispatchHeadIndex(state: SessionInputState): number {
    return state.pendingQueue.findIndex((item) => item.held !== true && !isUncertainIsolatedQueueItem(item));
  }

  private queueDispatchHead(state: SessionInputState): AgentInputQueuedMessage | undefined {
    return state.pendingQueue[this.queueDispatchHeadIndex(state)];
  }

  private isCompactRunnable(state: SessionInputState, compact: PendingCompactRequest): boolean {
    if (compact.waitForClientIds.length === 0) return true;
    const heldIds = new Set(
      state.pendingQueue
        .filter((item) => item.held === true || isUncertainIsolatedQueueItem(item))
        .map((item) => item.clientId),
    );
    return compact.waitForClientIds.every((id) => heldIds.has(id));
  }

  private blocksCombinedQueueDispatch(item: AgentInputQueuedMessage): boolean {
    return item.held === true || isUncertainIsolatedQueueItem(item) || this.hasCodexAccountReadRetry(item);
  }

  private isQueueRowProtectedFromSteer(state: SessionInputState, clientId: string): boolean {
    const item = state.pendingQueue.find(queued => queued.clientId === clientId);
    return item !== undefined && this.blocksCombinedQueueDispatch(item);
  }

  private acceptsQueueHold(state: SessionInputState, clientId: string): boolean {
    if (isHiddenPendingQueueClientId(clientId)) return false;
    if (state.steeringQueueClientIds.includes(clientId)) return false;
    if (state.directSteeringItems.some((item) => item.clientId === clientId)) return false;
    const target = state.pendingQueue.find((item) => item.clientId === clientId);
    if (isUncertainIsolatedQueueItem(target)) return false;
    return !(
      state.activeTurn?.item?.clientId === clientId && !isActiveTurnDispatched(state.activeTurn)
    );
  }

  private mapQueueRows(
    queue: readonly AgentInputQueuedMessage[],
    map: (item: AgentInputQueuedMessage) => AgentInputQueuedMessage,
  ): AgentInputQueuedMessage[] {
    let changed = false;
    const next = queue.map((item) => {
      const mapped = map(item);
      if (mapped !== item) changed = true;
      return mapped;
    });
    return changed ? next : [...queue];
  }

  async retryLastError(
    ...args: Parameters<AgentInputCoordinator['retryLastErrorWithOutcome']>
  ): Promise<AgentInputProjection> {
    const { projection } = await this.retryLastErrorWithOutcome(...args);
    return projection;
  }

  async retryLastErrorWithOutcome(
    sessionId: string,
    expectedQueueHeadClientId?: string,
    expectedSwitchRevision?: number,
    guards?: {
      beforeMutation?: () => Promise<void>;
      beforeDelivery?: () => Promise<void>;
      ownerConfirmed?: boolean;
      confirmedRecoveryClientId?: string;
      expectedTailRecoveryId?: string;
      tailRecoveryVisible?: () => boolean;
    },
  ): Promise<{ projection: AgentInputProjection; outcome: AutoRetryOutcome }> {
    const expectedTailRecoveryId = guards?.expectedTailRecoveryId;
    if (expectedTailRecoveryId !== undefined
      && (!this.isTailRecoveryCurrent(sessionId, expectedTailRecoveryId, true) || guards?.tailRecoveryVisible?.() === false)) {
      return { projection: this.getProjection(sessionId), outcome: 'superseded' };
    }
    const confirmedRecoveryClientId = typeof guards?.confirmedRecoveryClientId === 'string'
      && guards.confirmedRecoveryClientId.trim().length > 0
      ? guards.confirmedRecoveryClientId.trim()
      : undefined;
    const ownerConfirmed = guards?.ownerConfirmed === true
      && Boolean(confirmedRecoveryClientId)
      && !getDeviceLinkInvokeContext()?.sharedTask;
    const recovery = this.getState(sessionId).recovery;
    const claim = expectedQueueHeadClientId === undefined && recovery?.kind === 'active-turn'
      ? recovery : undefined;
    if (claim) this.manualRetryClaims.set(claim, (this.manualRetryClaims.get(claim) ?? 0) + 1);
    try {
      return await this.performRetryLastError(sessionId, {
        expectedQueueHeadClientId, expectedSwitchRevision, ...guards, ownerConfirmed, confirmedRecoveryClientId,
      });
    } finally {
      if (claim) {
        const remaining = (this.manualRetryClaims.get(claim) ?? 1) - 1;
        if (remaining > 0) this.manualRetryClaims.set(claim, remaining);
        else this.manualRetryClaims.delete(claim);
      }
    }
  }

  takeRetrySwitchRevision(sessionId: string, clientId: string | undefined): number | undefined {
    if (clientId === undefined) return undefined;
    const item = this.states.get(sessionId)?.activeTurn?.item;
    if (item?.clientId !== clientId) return undefined;
    const revision = this.retrySwitchRevisions.get(item);
    this.retrySwitchRevisions.delete(item);
    return revision;
  }

  async autoRetryLastError(
    sessionId: string,
    attemptToken: number,
    resumeExtra?: Pick<AutoResumeInfo, 'agentSwitch'>,
  ): Promise<AutoRetryOutcome> {
    const { outcome } = await this.performRetryLastError(sessionId, {
      auto: true,
      attemptToken,
      ...(resumeExtra ? { resumeExtra } : {}),
    });
    return outcome;
  }

  private async performRetryLastError(
    sessionId: string,
    opts?: {
      auto?: boolean;
      attemptToken?: number;
      beforeMutation?: () => Promise<void>;
      beforeDelivery?: () => Promise<void>;
      ownerConfirmed?: boolean;
      confirmedRecoveryClientId?: string;
      expectedQueueHeadClientId?: string;
      expectedSwitchRevision?: number;
      usageLimitWait?: { token: number; info: AutoResumeInfo; recoveryOwner: 'quota-reset' | 'provider-group' };
      networkRecoveryWait?: { token: number; info: AutoResumeInfo; scheduledContinuation?: AgentInputQueuedMessage; remoteRun?: RemoteRunResumePin; canClaim?: () => boolean };
      forceContinuationOnly?: boolean;
      beforeRecoveryDispatch?: () => Promise<void>;
      resumeExtra?: Pick<AutoResumeInfo, 'agentSwitch'>;
      expectedTailRecoveryId?: string;
      tailRecoveryVisible?: () => boolean;
    },
  ): Promise<{ projection: AgentInputProjection; outcome: AutoRetryOutcome }> {
    const state = this.getState(sessionId);
    const recovery = state.recovery;
    if (!recovery) {
      if (
        state.error !== null
        && (
          state.isolatedUncertainPeerClientIds.size > 0
          || state.pendingQueue.some((item) => isUncertainIsolatedQueueItem(item))
        )
      ) {
        return { projection: this.getProjection(sessionId), outcome: 'no-progress' };
      }
      return { projection: this.getProjection(sessionId), outcome: 'superseded' };
    }
    const expectedHead = opts?.expectedQueueHeadClientId;
    if (expectedHead !== undefined && (recovery.kind !== 'queue-head'
      || recovery.clientId !== expectedHead || !this.drainRowAtFront(sessionId, state, expectedHead))) {
      return { projection: this.getProjection(sessionId), outcome: 'superseded' };
    }
    if (this.hasUnknownOutcome(state) || this.isUncertainPeerDeliveryRecovery(state, recovery)) {
      return { projection: this.getProjection(sessionId), outcome: 'no-progress' };
    }
    const usageWait = opts?.usageLimitWait;
    const networkWait = opts?.networkRecoveryWait;
    const usageWaitSuperseded = (): boolean =>
      (usageWait !== undefined && !this.isUsageLimitWaitCurrent(sessionId, usageWait.token)) ||
      (networkWait !== undefined && !isNetworkRecoveryWaitLive(this.getState(sessionId), networkWait.token));
    if (usageWaitSuperseded()) {
      return { projection: this.getProjection(sessionId), outcome: 'superseded' };
    }
    const automatic = Boolean(opts?.auto || usageWait || networkWait);
    const retryOrigin = getDeviceLinkInvokeContext() ? 'device-link' : 'local';
    const claudeInvalidImage = recovery.kind === 'active-turn' && !recovery.item.createOpts.remoteHostId
      && this.deps.getAgentKind(sessionId) === 'claude-code'
      && isClaudeInvalidImageError({ message: state.error });
    if (automatic && claudeInvalidImage) {
      return { projection: this.getProjection(sessionId), outcome: 'superseded' };
    }
    if (!automatic) state.orcaReportsStopped = false;
    if (
      opts?.auto &&
      (!state.autoResumePending || state.autoResumeAttemptToken !== opts.attemptToken)
    ) {
      return { projection: this.getProjection(sessionId), outcome: 'superseded' };
    }
    const retryError = state.autoResumePending?.error ?? state.error ?? '';
    const codexInvalidEncryptedContent = recovery.kind === 'active-turn'
      && recovery.item.createOpts.agentKind === 'codex'
      && isInvalidEncryptedContentError(retryError)
      && !isRemoteCompactEncryptedContentError(retryError, state.autoResumePending?.reason ?? state.errorReason);
    if (automatic && codexInvalidEncryptedContent) {
      return { projection: this.getProjection(sessionId), outcome: 'no-progress' };
    }
    let continueItem: AgentInputQueuedMessage | null = null;
    let progressKnown = false;
    const previousAutoResumeInfo = opts?.auto ? state.autoResumePending : null;
    const remoteRunEnded = networkWait !== undefined && state.errorReason === REMOTE_RUN_ENDED_REASON;
    const providerRestart = state.errorReason === 'remote_agent_restarted';
    const automaticResumeInfo = opts?.auto
      ? previousAutoResumeInfo && opts.resumeExtra ? { ...previousAutoResumeInfo, ...opts.resumeExtra } : previousAutoResumeInfo
      : usageWait
        ? { ...usageWait.info, ...(state.error && !providerRestart ? { error: state.error } : {}) }
        : networkWait
          ? { ...networkWait.info, ...(state.error && !providerRestart ? { error: state.error } : {}) }
          : null;
    const attemptToken = opts?.auto ? (opts.attemptToken ?? null) : null;
    const reconnectNote = this.reconnectRecoveryNotes.get(recovery) ??
      ((state.errorReason ?? state.autoResumePending?.reason) === 'codex_reconnect_stalled'
        ? codexReconnectRecoveryNote({}) : undefined);
    const directGroupOnly = recovery.kind === 'active-turn' && this.providerGroupOnlyDirectInputs.has(recovery.item);
    const directAcpLead = this.directAcpLeadRecoveries.has(recovery);
    const recoveryReason = previousAutoResumeInfo?.reason ?? (networkWait ? state.errorReason : undefined);
    const freshFirstBeatCatalog =
      recoveryReason === ACP_TRANSIENT_MODEL_CATALOG_AUTO_RESUME_REASON &&
      this.acpTransientRebuildRecoveries.get(recovery)?.freshFirstBeatCatalog === true;
    const continuationOnly = claudeInvalidImage || codexInvalidEncryptedContent || opts?.forceContinuationOnly || directGroupOnly || directAcpLead || providerRestart || remoteRunEnded || reconnectNote !== undefined ||
      (!freshFirstBeatCatalog && isContinuationOnlyAutoResumeReason(recoveryReason));
    const groupRecovery = !directAcpLead && recovery.kind === 'active-turn'
      && isBotGroupClientId(recovery.item.retrySourceClientId ?? recovery.item.clientId);
    const groupRecoveryText = groupRecovery && recovery.kind === 'active-turn'
      && typeof recovery.item.chatMessage.content === 'string'
      ? recovery.item.chatMessage.content : recovery.kind === 'active-turn' ? recovery.item.text : '';
    let continueText = remoteRunEnded ? CONTINUE_AFTER_REMOTE_RUN_ENDED_PROMPT : groupRecovery && recovery.kind === 'active-turn'
      ? recovery.item.originalSyntheticTrigger === 'continue'
        ? groupRecoveryText
        : `${groupRecoveryText}\n\n${CONTINUE_AFTER_ERROR_PROMPT}`
      : CONTINUE_AFTER_ERROR_PROMPT;
    if (groupRecovery && recovery.kind === 'active-turn' && recovery.item.recoveryCheckpoint) {
      const previousCheckpoint = appendRecoveryCheckpointPrompt('', recovery.item.recoveryCheckpoint);
      if (previousCheckpoint && continueText.endsWith(previousCheckpoint)) {
        continueText = continueText.slice(0, -previousCheckpoint.length);
      }
    }
    if (providerRestart) {
      continueText += '\n\n[Host recovery] The provider process stopped or restarted during the previous turn.'
        + (automatic ? ' Cindy is automatically continuing the interrupted task in the original conversation.'
          : ' Continue the interrupted task in the original conversation.')
        + ' Some tools may already have executed on the task computer without their results reaching you.'
        + ' Check the current files, processes and external state before continuing; do not repeat side effects.';
    }
    const isSafetyRefusalRetry =
      this.safetyRefusalRecoveries.has(recovery)
      || (!automatic && isProviderSafetyRefusalError(state.error ?? '', state.errorReason));
    let recoveryCheckpoint: RecoveryCheckpoint | undefined;
    if (recovery.kind === 'active-turn') {
      let hasProgress = false;
      if (directAcpLead || isSafetyRefusalRetry) {
        progressKnown = true;
      } else if (this.deps.hasAssistantProgressAfter) {
        try {
          hasProgress = await this.deps.hasAssistantProgressAfter(sessionId, recovery.item.clientId);
          progressKnown = true;
        } catch {
        }
        if (this.getState(sessionId).recovery !== recovery) {
          return { projection: this.getProjection(sessionId), outcome: 'superseded' };
        }
        const latestAfterProgress = this.getState(sessionId);
        if (
          opts?.auto &&
          (!latestAfterProgress.autoResumePending ||
            latestAfterProgress.autoResumeAttemptToken !== attemptToken)
        ) {
          return { projection: this.getProjection(sessionId), outcome: 'superseded' };
        }
        if (usageWaitSuperseded()) {
          return { projection: this.getProjection(sessionId), outcome: 'superseded' };
        }
      } else if (continuationOnly || freshFirstBeatCatalog) {
        progressKnown = true;
      }
      if (!isSafetyRefusalRetry && (hasProgress || continuationOnly)) {
        if (hasProgress && this.deps.getRecoveryContextSnapshot) {
          try {
            const snapshot = await this.deps.getRecoveryContextSnapshot(
              sessionId,
              recovery.item.clientId,
            );
            const stateAfterSnapshot = this.getState(sessionId);
            if (stateAfterSnapshot.recovery !== recovery) {
              return { projection: this.getProjection(sessionId), outcome: 'superseded' };
            }
            if (
              opts?.auto &&
              (!stateAfterSnapshot.autoResumePending ||
                stateAfterSnapshot.autoResumeAttemptToken !== attemptToken)
            ) {
              return { projection: this.getProjection(sessionId), outcome: 'superseded' };
            }
            if (usageWaitSuperseded()) {
              return { projection: this.getProjection(sessionId), outcome: 'superseded' };
            }
            recoveryCheckpoint = buildRecoveryCheckpoint(
              automatic ? 'automatic' : 'manual',
              recovery.item.clientId,
              recovery.item.recoveryCheckpoint,
              snapshot,
              automatic ? automaticResumeInfo?.attempt : undefined,
            );
            continueText = appendRecoveryCheckpointPrompt(continueText, recoveryCheckpoint);
          } catch (err) {
            log.warn('recovery checkpoint read failed; using generic continuation', {
              sessionId,
              error: errorMessage(err),
            });
            const stateAfterCatch = this.getState(sessionId);
            if (stateAfterCatch.recovery !== recovery) {
              return { projection: this.getProjection(sessionId), outcome: 'superseded' };
            }
            if (
              opts?.auto &&
              (!stateAfterCatch.autoResumePending ||
                stateAfterCatch.autoResumeAttemptToken !== attemptToken)
            ) {
              return { projection: this.getProjection(sessionId), outcome: 'superseded' };
            }
            if (usageWaitSuperseded()) {
              return { projection: this.getProjection(sessionId), outcome: 'superseded' };
            }
          }
        }
        const clientId = crypto.randomUUID();
        continueItem = acceptTaskActionRecoveryCopy(recovery.item, {
          ...recovery.item,
          clientId,
          text: continueText,
          originalSyntheticTrigger: 'continue',
          replayOf: undefined,
          persistedContent: continueText,
          autoResume: automatic ? true : undefined,
          recoveryCheckpoint,
          autoResumeInfo: automatic ? (automaticResumeInfo ?? undefined) : undefined,
          files: groupRecovery && !remoteRunEnded ? recovery.item.files : undefined,
          mentions: undefined,
          retrySourceClientId: recovery.item.retrySourceClientId ?? recovery.item.supersedesUserClientId ?? recovery.item.clientId,
          supersedesUserClientId: undefined,
          createOpts: automatic || reconnectNote !== undefined || ((claudeInvalidImage || codexInvalidEncryptedContent) && !hasProgress)
            ? { ...recovery.item.createOpts }
            : { ...recovery.item.createOpts, planMode: false },
          chatMessage: {
            clientId,
            role: 'user',
            content: continueText,
            createdAt: new Date().toISOString(),
          },
        });
      }
    }
    const recoveryRow = recovery.kind === 'queue-head'
      ? this.drainRowAtFront(sessionId, state, recovery.clientId) : undefined;
    const hadFrontQueueHead = recovery.kind === 'queue-head' && Boolean(recoveryRow);
    const reportPreparation = opts?.auto && previousAutoResumeInfo?.reason === 'orca-report-preparation'
      && recoveryRow?.orcaReportDelivery && !recoveryRow.orcaReportDelivery.recoveryBlocked;
    const startupAdmission = opts?.auto && isStartupTakeoverReason(previousAutoResumeInfo?.reason);
    const waitingQueueHead = (usageWait || networkWait || reportPreparation || startupAdmission) && Boolean(recoveryRow);
    if (automatic && !waitingQueueHead && (recovery.kind !== 'active-turn' || (!continueItem && !progressKnown))) {
      log.debug('auto retry skipped — progress state is not safe to resend', {
        sessionId,
        recoveryKind: recovery.kind,
        progressKnown,
      });
      return { projection: this.getProjection(sessionId), outcome: 'no-progress' };
    }
    const previousFailureEpoch = this.tailFailureEpochs.get(state) ?? 0;
    const previousError = state.error;
    const previousErrorReason = state.errorReason;
    const previousErrorInstanceId = state.errorInstanceId;
    const previousErrorPersistBinding = state.errorPersistBinding;
    const previousToolLoop = state.toolLoop;
    const previousOutputLimit = state.outputLimit;
    const previousActionRequired = state.actionRequired;
    const previousStickyError = state.stickyError;
    const quotaOrigin = (usageWait || networkWait) ? this.scheduledQuotaOrigin(sessionId) : undefined;
    let retryItem = recovery.kind === 'active-turn' ? recovery.item : null;
    if (retryItem && groupRecovery) retryItem = { ...retryItem, text: groupRecoveryText };
    const stripUnreadableMedia = !continueItem && !automatic && this.acpUnreadableMediaRecoveries.has(recovery);
    if (stripUnreadableMedia && retryItem) {
      retryItem = stripQueuedMessageAttachments(retryItem);
      if (!hasRetryableQueuedContent(retryItem)) {
        log.debug('attachment-only retry skipped for unreadable media rejection', { sessionId });
        return { projection: this.getProjection(sessionId), outcome: 'no-progress' };
      }
    }
    const stripUnsupportedImages = !continueItem && retryItem !== null &&
      isUnsupportedResponsesImageErrorPayload(state.error ?? state.stickyError, { includeAnthropicFeature: false });
    if (stripUnsupportedImages && retryItem) {
      retryItem = stripQueuedMessageImages(retryItem);
      if (!hasRetryableQueuedContent(retryItem)) {
        log.debug('image-only retry skipped for unsupported Chat bridge input', { sessionId });
        return { projection: this.getProjection(sessionId), outcome: 'no-progress' };
      }
    }
    const checkFiles = !automatic && !continueItem && retryItem ? persistedAttachmentError(retryItem) : undefined;
    const attachmentError = checkFiles ? await checkFiles : undefined;
    if (checkFiles || opts?.beforeMutation) {
      if (opts?.beforeMutation) await opts.beforeMutation();
      const latest = this.getState(sessionId);
      if (
        latest.recovery !== recovery ||
        (hadFrontQueueHead &&
          recovery.kind === 'queue-head' &&
          !this.drainRowAtFront(sessionId, latest, recovery.clientId))
      )
        return { projection: this.getProjection(sessionId), outcome: 'superseded' };
    }
    if (opts?.expectedTailRecoveryId !== undefined
      && (!this.isTailRecoveryCurrent(sessionId, opts.expectedTailRecoveryId, true) || opts.tailRecoveryVisible?.() === false)) {
      return { projection: this.getProjection(sessionId), outcome: 'superseded' };
    }
    if (!automatic && recovery.kind === 'queue-head'
      && opts?.confirmedRecoveryClientId !== undefined && opts.confirmedRecoveryClientId !== recovery.clientId
      && this.isUnverifiedCodexAccountReadRetry(this.drainRowAtFront(sessionId, state, recovery.clientId))) {
      return { projection: this.getProjection(sessionId), outcome: 'superseded' };
    }
    if (attachmentError) {
      state.error = attachmentError;
      clearErrorProjectionSignals(state);
      state.stickyError = null;
      this.emitProjection(sessionId);
      return { projection: this.getProjection(sessionId), outcome: 'no-progress' };
    }
    const continuation = networkWait?.scheduledContinuation;
    if (continuation) {
      if (!waitingQueueHead || !this.drainRowAtFront(sessionId, state, continuation.clientId) || usageWaitSuperseded()) {
        return { projection: this.getProjection(sessionId), outcome: 'superseded' };
      }
    }
    const admittedRetry = recovery.kind === 'active-turn' ? continueItem ?? retryItem
      : continuation ?? state.pendingQueue.find(item => item.clientId === recovery.clientId);
    if (admittedRetry) this.deps.assertQueuedInputAdmissible?.(admittedRetry);
    if (!automatic && this.shouldCloseRuntimeForManualRetry(sessionId, state, recovery)) {
      const runtimeBeforeClose = this.deps.getTurnSessionIdentity?.(sessionId) ?? null;
      if (runtimeBeforeClose) this.poisonedAcpRuntimeSessions.delete(runtimeBeforeClose);
      try {
        await this.deps.closeSessionForRebuild(sessionId);
      } catch (err) {
        log.warn('manual retry runtime rebuild close failed', {
          sessionId,
          error: errorMessage(err),
        });
      }
      const latestAfterClose = this.getState(sessionId);
      if (
        latestAfterClose.recovery !== recovery ||
        (hadFrontQueueHead &&
          recovery.kind === 'queue-head' &&
          !this.drainRowAtFront(sessionId, latestAfterClose, recovery.clientId))
      ) {
        return { projection: this.getProjection(sessionId), outcome: 'superseded' };
      }
      if (opts?.expectedTailRecoveryId !== undefined
        && (!this.isTailRecoveryCurrent(sessionId, opts.expectedTailRecoveryId, true) || opts.tailRecoveryVisible?.() === false)) {
        return { projection: this.getProjection(sessionId), outcome: 'superseded' };
      }
      const refreshedAdmittedRetry = recovery.kind === 'active-turn' ? continueItem ?? retryItem
        : continuation ?? this.getState(sessionId).pendingQueue.find(item => item.clientId === recovery.clientId);
      if (refreshedAdmittedRetry) this.deps.assertQueuedInputAdmissible?.(refreshedAdmittedRetry);
    }
    if (!automatic && this.shouldRetryCodexSharedAuthLink(sessionId, state, admittedRetry)) {
      this.codexSharedLinkErrorSessions.delete(state);
      try {
        await this.deps.retryCodexSharedAuthLink?.();
      } catch (err) {
        log.warn('manual codex shared auth link retry failed', {
          sessionId,
          error: errorMessage(err),
        });
      }
      const latestAfterRetry = this.getState(sessionId);
      if (
        latestAfterRetry.recovery !== recovery ||
        (hadFrontQueueHead &&
          recovery.kind === 'queue-head' &&
          !this.drainRowAtFront(sessionId, latestAfterRetry, recovery.clientId))
      ) {
        return { projection: this.getProjection(sessionId), outcome: 'superseded' };
      }
      if (opts?.expectedTailRecoveryId !== undefined
        && (!this.isTailRecoveryCurrent(sessionId, opts.expectedTailRecoveryId, true) || opts.tailRecoveryVisible?.() === false)) {
        return { projection: this.getProjection(sessionId), outcome: 'superseded' };
      }
      const refreshedAdmittedRetry = recovery.kind === 'active-turn' ? continueItem ?? retryItem
        : continuation ?? this.getState(sessionId).pendingQueue.find(item => item.clientId === recovery.clientId);
      if (refreshedAdmittedRetry) this.deps.assertQueuedInputAdmissible?.(refreshedAdmittedRetry);
    }
    if (networkWait?.canClaim) {
      if (this.getState(sessionId).recovery !== recovery || usageWaitSuperseded()) {
        return { projection: this.getProjection(sessionId), outcome: 'superseded' };
      }
      if (!networkWait.canClaim()) return { projection: this.getProjection(sessionId), outcome: 'superseded' };
    }
    if (continuation) {
      const replaced = this.drainRowAtFront(sessionId, state, continuation.clientId)!;
      this.preserveCodexAccountReadRetry(replaced, continuation);
      state.pendingQueue[state.pendingQueue.indexOf(replaced)] = continuation;
    }
    if (automatic && (usageWait || networkWait || startupAdmission) && recovery.kind === 'queue-head') {
      const schedulerHead = this.drainRowAtFront(sessionId, state, recovery.clientId);
      const schedulerOrigin = schedulerHead && (schedulerHead.origin ?? this.quotaScheduleOrigins.get(schedulerHead));
      if (
        schedulerHead &&
        schedulerOrigin?.kind === 'scheduler' &&
        schedulerOrigin.runId
      ) {
        this.deps.onSchedulerQueueHeadRetryClaim?.(
          sessionId,
          schedulerHead.clientId,
          schedulerOrigin.runId,
          ...(startupAdmission && attemptToken !== null ? [attemptToken] : []),
        );
      }
    }
    const retryingByokRevocation = !automatic && state.errorReason === ACP_BYOK_MODEL_RELAY_REVOKED_REASON;
    state.error = null;
    clearErrorProjectionSignals(state);
    state.stickyError = null;
    state.autoResumePending = null;
    if (!opts?.auto) {
      this.cancelRemoteStartupLease(state);
      state.autoResumeAttemptToken = null;
      if (recovery.kind === 'active-turn') state.workerRecoveryAbandonment += 1;
    }
    state.usageLimitWait = null;
    state.networkRecoveryWait = null;
    state.recovery = null;
    const recoveryClientId = recovery.kind === 'active-turn' ? recovery.item.clientId : recovery.clientId;
    const ownerConfirmedManualRetry = !automatic
      && opts?.ownerConfirmed === true
      && typeof opts?.confirmedRecoveryClientId === 'string'
      && opts.confirmedRecoveryClientId.length > 0
      && opts.confirmedRecoveryClientId === recoveryClientId
      && !getDeviceLinkInvokeContext()?.sharedTask;
    const retryRow = recovery.kind === 'queue-head'
      ? this.drainRowAtFront(sessionId, state, recovery.clientId) : undefined;
    if (retryRow) {
      const head = retryRow;
      if (expectedHead !== undefined && opts?.expectedSwitchRevision !== undefined) {
        this.retrySwitchRevisions.set(head, opts.expectedSwitchRevision);
      } else {
        this.retrySwitchRevisions.delete(head);
      }
      if (ownerConfirmedManualRetry && !head.sharedTaskAuthor) {
        this.ownerManualCompanionFailoverItems.add(head);
      } else if (usageWait?.recoveryOwner !== 'provider-group') {
        this.ownerManualCompanionFailoverItems.delete(head);
      }
      if (isSafetyRefusalRetry) {
        this.safetyRefusalRetryMeta.set(head, deriveSafetyRefusalRetryIds(head));
      }
      if (!automatic && isManualUiOrigin(head.origin)) this.manualUiInputs.set(head, retryOrigin);
    }
    if (waitingQueueHead && networkWait?.remoteRun) {
      const head = retryRow!;
      head.createOpts = { ...head.createOpts };
      bindRemoteRunResume(head.createOpts, networkWait.remoteRun);
    }
    if (waitingQueueHead && automaticResumeInfo) {
      retryRow!.autoResumeInfo = automaticResumeInfo;
      if (quotaOrigin) {
        this.quotaScheduleOrigins.set(retryRow!, quotaOrigin);
        this.scheduledQuotaRetryItems.add(retryRow!);
      }
      if ((usageWait || networkWait) && state.queuePausedByRestore) this.restorePauseBypassItems.add(retryRow!);
    }
    if (recovery.kind === 'active-turn') {
      let item = continueItem;
      let replayFollowers: AgentInputQueuedMessage[] = [];
      if (!item) {
        const clientId = crypto.randomUUID();
        item = acceptTaskActionRecoveryCopy(recovery.item, {
          ...(retryItem ?? recovery.item),
          clientId,
          autoResume: automatic ? true : undefined,
          autoResumeInfo: automatic ? (automaticResumeInfo ?? undefined) : undefined,
          ...replayIdentity(recovery.item, automatic),
          chatMessage: {
            ...(retryItem ?? recovery.item).chatMessage,
            clientId,
            createdAt: new Date().toISOString(),
          },
        });
        const batch = this.persistedBatchFollowers.get(recovery.item);
        replayFollowers = (batch?.followers ?? []).flatMap((member) => {
          const source = stripUnsupportedImages ? stripQueuedMessageImages(member) : member;
          const replaySource = stripUnreadableMedia ? stripQueuedMessageAttachments(source) : source;
          if ((stripUnsupportedImages || stripUnreadableMedia) && !hasRetryableQueuedContent(replaySource)) return [];
          const followerClientId = crypto.randomUUID();
          return [acceptTaskActionRecoveryCopy(member, {
            ...replaySource,
            clientId: followerClientId,
            autoResume: automatic ? true : undefined,
            autoResumeInfo: automatic ? (automaticResumeInfo ?? undefined) : undefined,
            ...replayIdentity(member, automatic),
            chatMessage: { ...replaySource.chatMessage, clientId: followerClientId, createdAt: new Date().toISOString() },
          })];
        });
        if (batch && replayFollowers.length) {
          this.replayBatches.set(item, { source: batch.source, followers: replayFollowers });
        }
      }
      if (!item.sharedTaskAuthor && (
        ownerConfirmedManualRetry
        || (usageWait?.recoveryOwner === 'provider-group'
          && this.hasOwnerManualCompanionFailover(recovery.item))
      )) {
        this.ownerManualCompanionFailoverItems.add(item);
      }
      for (const replayItem of [item, ...replayFollowers]) {
        delete replayItem.expiresAtMs;
        this.acceptedHistoryReplays.add(replayItem);
      }
      if (continueItem && remoteRunEnded && networkWait?.remoteRun) {
        bindRemoteRunResume(item.createOpts, networkWait.remoteRun);
      }
      if (continueItem && reconnectNote) this.reconnectRecoveryNotes.set(item, reconnectNote);
      if (recovery.item.feishuGuestScope && !item.feishuGuestScope) {
        item.feishuGuestScope = recovery.item.feishuGuestScope;
      }
      if (recovery.item.channelGuestInput && !item.channelGuestInput) {
        item.channelGuestInput = true;
      }
      if (recovery.item.peerInbox) {
        item.peerInbox = {
          ...recovery.item.peerInbox,
          claimClientId: recovery.item.peerInbox.claimClientId ?? recovery.item.clientId,
        };
      }
      inheritTelegramQuestionRetry(recovery.item, item);
      inheritHostWakeRetry(recovery.item, item);
      if ((opts?.auto && attemptToken !== null) || usageWait || networkWait) {
        this.pendingAutoResumeRecoveries.set(item.clientId, {
          sessionId,
          stateRef: state,
          failureEpoch: previousFailureEpoch,
          recoveryOwner: usageWait?.recoveryOwner ?? (networkWait ? 'network-recovery' : 'interrupted'),
          ...(opts?.beforeRecoveryDispatch ? { beforeDispatch: opts.beforeRecoveryDispatch } : {}),
          recovery,
          error: previousError,
          errorReason: previousErrorReason,
          errorInstanceId: previousErrorInstanceId,
          errorPersistBinding: previousErrorPersistBinding,
          toolLoop: previousToolLoop,
          outputLimit: previousOutputLimit,
          actionRequired: previousActionRequired,
          stickyError: previousStickyError,
          autoResumeInfo: previousAutoResumeInfo,
          attemptToken,
        });
      }
      if (quotaOrigin) this.quotaScheduleOrigins.set(item, quotaOrigin);
      if (!automatic && isSchedulerManagedInput(item)) item.origin = undefined;
      if (!automatic && isManualUiOrigin(item.origin)) this.manualUiInputs.set(item, retryOrigin);
      if (opts?.beforeDelivery) for (const replayItem of [item, ...replayFollowers]) bindTaskActionInput(sessionId, replayItem, opts.beforeDelivery);
      if ((usageWait || networkWait) && state.queuePausedByRestore) this.restorePauseBypassItems.add(item);
      if (retryingByokRevocation) this.byokManualRetryRecoveries.set(item, recovery);
      if (isSafetyRefusalRetry) {
        this.safetyRefusalRetryMeta.set(item, deriveSafetyRefusalRetryIds(item, recovery.item.clientId));
      }
      state.pendingQueue.unshift(item, ...replayFollowers);
      for (const queued of [item, ...replayFollowers].reverse()) this.prependPendingCompactWaitClientId(state, queued.clientId);
      this.deps.onUiRetry?.(
        sessionId,
        item.clientId,
        automatic ? 'auto' : 'manual',
        attemptToken ?? undefined,
      );
    }
    if (!automatic) {
      if (recovery.kind === 'queue-head' && retryRow
        && (opts?.confirmedRecoveryClientId === undefined || opts.confirmedRecoveryClientId === recovery.clientId)
        && this.isUnverifiedCodexAccountReadRetry(retryRow)) {
        this.explicitlyResumedUnverifiedCodex.add(retryRow);
      }
      this.noteUserAction(sessionId);
    }
    this.emit(sessionId);
    this.scheduleDrain(sessionId, 'retry');
    this.scheduleExternalTurnRetryIfNeeded(sessionId, state, 'retry');
    return { projection: this.getProjection(sessionId), outcome: 'resumed' };
  }

  skippedOversizedInputClientId(sessionId: string, claim: ClaimedOversizedInput): string | undefined {
    const state = this.states.get(sessionId);
    const recovery = state?.recovery;
    if (!state?.error || state.queuePaused || state.queuePausedByRestore || recovery?.kind !== 'active-turn' ||
      recovery.item.clientId !== claim.inputClientId || recovery.item.autoResume ||
      recovery.item.originalSyntheticTrigger) return;
    const owner = this.terminalRecoveryOwners.get(recovery);
    if (owner?.instanceId !== claim.instanceId || owner.generation !== claim.generation) return;
    if (state.pendingQueue.some(item => item.clientId !== claim.inputClientId && !item.autoResume &&
      !item.originalSyntheticTrigger && !isAutomaticOriginItem(item) && !item.botTaskCoordination && !item.sourcePlugin)) {
      return claim.inputClientId;
    }
  }

  clearError(sessionId: string, opts?: { expectedTailRecoveryId?: string }): AgentInputProjection {
    if (opts?.expectedTailRecoveryId !== undefined && !this.isTailRecoveryCurrent(sessionId, opts.expectedTailRecoveryId)) {
      return this.getProjection(sessionId);
    }
    const state = this.getState(sessionId);
    if (state.error === null && state.detachedSteerPersistenceError !== null &&
        this.toProjection(sessionId, state).error === state.detachedSteerPersistenceError.message) {
      state.detachedSteerPersistenceError = null;
    }
    const head = this.drainQueueHead(sessionId, state) ?? this.queueDispatchHead(state) ?? state.pendingQueue[0];
    if (head) {
      this.queuedRemoteCompatRefusals.delete(head);
      this.safetyRefusalRetryMeta.delete(head);
    }
    this.revokeOwnerManualCompanionFailover(state);
    if (state.autoResumePending) this.deps.onUserEnqueue?.(sessionId);
    this.cancelRemoteStartupLease(state, { clearProjection: true });
    this.cancelPreparedAutoResume(sessionId, state);
    const shouldDrainTail = state.recovery?.kind === 'active-turn';
    if (shouldDrainTail) state.workerRecoveryAbandonment += 1;
    if (isCodexSharedAuthLinkUnavailableError(state.error ?? state.stickyError ?? '')) {
      this.codexSharedLinkErrorSessions.add(state);
    }
    state.error = null;
    clearErrorProjectionSignals(state);
    state.stickyError = null;
    state.autoResumePending = null;
    state.autoResumeAttemptToken = null;
    state.usageLimitWait = null;
    state.networkRecoveryWait = null;
    state.providerGroupSwitchHold = null;
    if (state.recovery?.kind !== 'queue-head') {
      state.recovery = null;
    }
    this.emit(sessionId);
    if (shouldDrainTail) this.scheduleDrain(sessionId, 'clear-active-turn-error');
    return this.getProjection(sessionId);
  }

  remove(sessionId: string, clientId: string): AgentInputProjection {
    return this.removeQueuedInput(sessionId, clientId);
  }

  private isPendingSessionInputExpired(item: AgentInputQueuedMessage): boolean {
    return item.expiresAtMs !== undefined && item.origin?.kind === 'session'
      && (this.deps.now?.() ?? Date.now()) >= item.expiresAtMs;
  }

  private expirePendingSessionInput(sessionId: string, item: AgentInputQueuedMessage): boolean {
    if (!this.isPendingSessionInputExpired(item)) return false;
    this.removeQueuedInput(sessionId, item.clientId, false, true);
    return true;
  }

  private noteFailedQueueHeadRemoval(
    item: AgentInputQueuedMessage, action: 'retired' | 'discarded',
  ): void {
    observeSendDiagnostic(() => {
      if (this.notedFailedQueueHeads.has(item)) return;
      this.notedFailedQueueHeads.add(item);
      recordSendDiagnostic('failed queue head removed', action, () => ({
        action, clientRef: sendDiagnosticRef(item.clientId), origin: item.orcaReportDelivery ? 'orca-report' : 'other-input',
      }));
    });
  }

  private discardQueuedMessage(
    ...args: Parameters<NonNullable<AgentInputCoordinatorDeps['onDiscardedQueuedMessage']>>
  ): void {
    const [sessionId, item, options] = args;
    const recovery = this.states.get(sessionId)?.recovery;
    this.deps.onDiscardedQueuedMessage?.(...args);
    observeSendDiagnostic(() => {
      const failed = this.failedQueueHeads.has(item) || (recovery?.kind === 'queue-head' && recovery.clientId === item.clientId);
      if (failed && !options?.mergedInto) this.noteFailedQueueHeadRemoval(item, 'discarded');
    });
  }

  private recordPreAcceptFailure(item: AgentInputQueuedMessage, active: ActiveTurn, error: unknown): void {
    const remote = remoteSendFailureOf(error);
    const category = remote ? `${remote.hop}:${remote.stage}` : active.dispatchLifecycle;
    recordSendDiagnostic('pre-accept send failed', category, () => ({
      hop: 'unobserved', ...remote, queueStage: active.dispatchLifecycle,
      clientRef: sendDiagnosticRef(item.clientId), generation: active.generation,
    }));
  }

  private retireFailedQueueHead(sessionId: string, state: SessionInputState, clientId: string): void {
    const failed = state.pendingQueue.find(item => item.clientId === clientId);
    if (failed) {
      this.ownerManualCompanionFailoverItems.delete(failed);
      state.pendingQueue = state.pendingQueue.filter(item => item.clientId !== clientId);
      this.removePendingCompactWaitClientId(state, clientId);
      state.queueEditLocks.delete(clientId);
      if (canKeepUnsentInput(failed)) {
        this.keepUnsentInput(sessionId, state, { generation: crypto.randomUUID(), item: failed });
        recordUnsentInputDiagnostic('retain', 'failed_head_retired');
      } else {
        this.discardQueuedMessage(sessionId, failed);
        this.discardReplayFollowers(sessionId, failed);
      }
    }
    this.clearErrorUnlessQueueHeadBlocked(state, clientId);
    if (failed) this.noteFailedQueueHeadRemoval(failed, 'retired');
  }

  private keepUnsentInput(sessionId: string, state: SessionInputState, entry: RetainedUnsentInput): void {
    state.unsentInputs.set(entry.item.clientId, entry);
    if (state.unsentInputs.size <= MAX_UNSENT_INPUTS) return;
    const oldest = state.unsentInputs.values().next().value;
    if (oldest) this.discardUnsentInput(sessionId, state, oldest.item);
  }

  private discardUnsentInput(sessionId: string, state: SessionInputState, item: AgentInputQueuedMessage): void {
    state.unsentInputs.delete(item.clientId);
    this.rememberQueueWithdrawal(state, item.clientId);
    this.discardQueuedMessage(sessionId, item, { sealDelivery: true });
  }

  private rememberQueueWithdrawal(state: SessionInputState, clientId: string): void {
    if (!clientId) return;
    if (state.withdrawnQueueClientIds.includes(clientId)) {
      state.withdrawnQueueClientIds = state.withdrawnQueueClientIds.filter((id) => id !== clientId);
    }
    state.withdrawnQueueClientIds.push(clientId);
    if (state.withdrawnQueueClientIds.length > AgentInputCoordinator.RECENT_ENQUEUED_CLIENT_IDS_LIMIT) {
      state.withdrawnQueueClientIds.shift();
    }
  }

  async mutateUnsentInput(sessionId: string, mutation: UnsentInputMutation): Promise<AgentInputProjection & { inputDeliveryCancelled?: boolean }> {
    const state = this.getState(sessionId);
    const entry = state.unsentInputs.get(mutation.clientId);
    if (!entry || entry.generation !== mutation.generation) {
      recordUnsentInputDiagnostic('mutate', !entry
        ? (mutation.action === 'delete' ? 'delete_missing' : 'retry_missing')
        : (mutation.action === 'delete' ? 'delete_stale' : 'retry_stale'));
      await this.deps.awaitQueuePersistence?.(sessionId);
      return { ...this.getProjection(sessionId), ...(mutation.action === 'delete' ? { inputDeliveryCancelled: false } : {}) };
    }
    const { item } = entry;
    if (mutation.action === 'delete') {
      this.discardUnsentInput(sessionId, state, item);
      this.emit(sessionId);
      try {
        await this.deps.awaitQueuePersistence?.(sessionId);
      } catch (error) {
        recordUnsentInputDiagnostic('mutate', 'delete_failed');
        throw error;
      }
      recordUnsentInputDiagnostic('mutate', 'delete_applied');
      return { ...this.getProjection(sessionId), inputDeliveryCancelled: true };
    }

    try {
      this.deps.assertQueuedInputAdmissible?.(item);
    } catch (error) {
      recordUnsentInputDiagnostic('mutate', 'retry_failed');
      throw error;
    }
    const lock = `unsent-retry:${entry.generation}`;
    state.queueInteractionLocks = toggleQueueLock(state.queueInteractionLocks, lock, true);
    this.cancelPreparedAutoResume(sessionId, state);
    state.unsentInputs.delete(item.clientId);
    this.clearTurnRecoveryForNewInput(state, !getDeviceLinkInvokeContext()?.sharedTask);
    const recovery = state.recovery;
    if (recovery?.kind === 'queue-head' && !this.queueHeadWaits.has(recovery)) {
      this.retireFailedQueueHead(sessionId, state, recovery.clientId);
    }
    if (state.queuedRoute) rebaseQueuedItemRoute(item, state.queuedRoute);
    this.queuedRemoteCompatRefusals.delete(item);
    delete item.held;
    if (this.isUnverifiedCodexAccountReadRetry(item)) {
      this.explicitlyResumedUnverifiedCodex.add(item);
    }
    state.pendingQueue.push(item);
    this.rememberEnqueuedClientId(state, item.clientId);
    if (state.queuePausedByRestore) {
      state.queuePaused = false;
      state.queuePausedByRestore = false;
    }
    this.noteUserAction(sessionId);
    this.emit(sessionId);
    try {
      await this.deps.awaitQueuePersistence?.(sessionId);
    } catch (error) {
      if (this.states.get(sessionId) === state && state.pendingQueue.includes(item)) {
        this.explicitlyResumedUnverifiedCodex.delete(item);
        state.pendingQueue = state.pendingQueue.filter(queued => queued !== item);
        this.keepUnsentInput(sessionId, state, entry);
        this.emit(sessionId);
      }
      recordUnsentInputDiagnostic('mutate', 'retry_failed');
      throw error;
    } finally {
      if (this.states.get(sessionId) === state) this.setInteractionLock(sessionId, lock, false);
    }
    recordUnsentInputDiagnostic('mutate', 'retry_queued');
    return this.getProjection(sessionId);
  }

  discardRejectedInput(sessionId: string, item: AgentInputQueuedMessage): boolean {
    const state = this.states.get(sessionId);
    if (!state?.pendingQueue.includes(item) || state.steeringQueueClientIds.includes(item.clientId) || this.isInFlightPeerSteer(sessionId, item.clientId)) return false;
    this.removeQueuedInput(sessionId, item.clientId, true);
    return true;
  }

  private removeQueuedInput(sessionId: string, clientId: string, admissionFailed = false, expired = false): AgentInputProjection {
    const state = this.getState(sessionId);
    assertSharedTaskQueueMutation(getDeviceLinkInvokeContext()?.sharedTask, sessionId, 'input.withdraw', state.pendingQueue.find((item) => item.clientId === clientId));
    if (state.steeringQueueClientIds.includes(clientId) || this.isInFlightPeerSteer(sessionId, clientId)) return this.getProjection(sessionId);
    const before = state.pendingQueue.length;
    const removed = state.pendingQueue.find((q) => q.clientId === clientId);
    if (isUncertainIsolatedQueueItem(removed)) return this.getProjection(sessionId);
    state.pendingQueue = state.pendingQueue.filter((q) => q.clientId !== clientId);
    if (removed) {
      if (admissionFailed) this.discardQueuedMessage(sessionId, removed, { admissionFailed: true });
      else if (expired) this.discardQueuedMessage(sessionId, removed, { expired: true });
      else this.discardQueuedMessage(sessionId, removed);
    }
    if (removed) {
      state.recentEnqueuedClientIds = state.recentEnqueuedClientIds.filter((id) => id !== clientId);
      if (!admissionFailed) this.rememberQueueWithdrawal(state, clientId);
    }
    if (removed) this.removePendingCompactWaitClientId(state, removed.clientId);
    state.queueEditLocks.delete(clientId);
    state.pendingEdits.delete(clientId);
    const hadAutoResumePending = state.autoResumePending !== null;
    if (
      state.remoteStartupLease &&
      (state.remoteStartupLease.clientId === clientId || !this.drainRowAtFront(sessionId, state, state.remoteStartupLease.clientId))
    ) {
      this.cancelRemoteStartupLease(state, { clearProjection: true });
    }
    if (state.recovery?.kind === 'queue-head' && state.recovery.clientId === clientId) {
      if (hadAutoResumePending || state.autoResumePending !== null) {
        this.deps.onUserEnqueue?.(sessionId);
      }
      state.autoResumePending = null;
      state.autoResumeAttemptToken = null;
      state.usageLimitWait = null;
      state.networkRecoveryWait = null;
      state.providerGroupSwitchHold = null;
      state.error = null;
      clearErrorProjectionSignals(state);
      state.stickyError = null;
      state.recovery = null;
    }
    if (removed && state.uncertainDeliveryClientId === clientId) {
      state.uncertainDeliveryClientId = null;
    }
    if (state.pendingQueue.length === 0) {
      state.queuePaused = false;
      state.queuePausedByRestore = false;
      state.uncertainDeliveryClientId = null;
    }
    if (
      state.pendingQueue.length === 0 ||
      (state.credentialSwitchWait && removed?.clientId === state.credentialSwitchWait.clientId)
    ) {
      this.clearCredentialSwitchWait(state);
    }
    this.emit(sessionId);
    if (state.pendingQueue.length !== before) this.scheduleDrain(sessionId, 'remove');
    return this.getProjection(sessionId);
  }

  assertQueueEditHost(expected?: string): void {
    if (expected !== undefined && expected !== this.projectionHost) {
      throw new Error('[PRECONDITION_FAILED] QUEUE_EDIT_HOST_CHANGED');
    }
  }

  updateText(
    sessionId: string,
    clientId: string,
    newText: string,
    sessionRefs?: AgentInputQueuedMessage['sessionRefs'],
    trustedSessionReferenceContexts?: AgentInputSessionReferenceContext[],
    requireTrustedSnapshot = false,
    finalizeUpdatedMessage?: (
      updated: AgentInputQueuedMessage,
      previous: AgentInputQueuedMessage,
    ) => AgentInputQueuedMessage,
    sessionRefDevices?: AgentInputQueuedMessage['sessionRefDevices'],
  ): AgentInputProjection {
    const trimmed = newText.trim();
    if (!trimmed) return this.getProjection(sessionId);
    const state = this.getState(sessionId);
    assertSharedTaskQueueMutation(getDeviceLinkInvokeContext()?.sharedTask, sessionId, 'input.edit', state.pendingQueue.find((item) => item.clientId === clientId));
    if (state.pendingEdits.has(clientId) || state.steeringQueueClientIds.includes(clientId) || this.isInFlightPeerSteer(sessionId, clientId)) return this.getProjection(sessionId);
    const existing = state.pendingQueue.find((entry) => entry.clientId === clientId);
    if (isUncertainIsolatedQueueItem(existing)) return this.getProjection(sessionId);
    state.pendingQueue = state.pendingQueue.map((entry) => {
      if (entry.clientId !== clientId) return entry;
      const replacement = editQueueText(entry, newText, sessionRefs, sessionRefDevices,
        trustedSessionReferenceContexts, requireTrustedSnapshot, finalizeUpdatedMessage);
      this.deps.assertQueuedInputAdmissible?.(replacement);
      return this.preserveRestoredQueueProvenance(entry, replacement);
    });
    this.emit(sessionId);
    return this.getProjection(sessionId);
  }

  updateQueuedWorkingDir(sessionId: string, workingDir: string): void {
    const state = this.states.get(sessionId);
    if (!state || state.pendingQueue.length === 0) return;
    let changed = false;
    state.pendingQueue = state.pendingQueue.map((entry) => {
      if (entry.workingDir === workingDir && entry.createOpts.workingDir === workingDir) {
        return entry;
      }
      changed = true;
      return this.preserveRestoredQueueProvenance(entry, {
        ...entry,
        workingDir,
        createOpts: {
          ...entry.createOpts,
          workingDir,
        },
      });
    });
    if (changed) {
      this.emit(sessionId);
    }
  }

  updateContent(
    sessionId: string,
    clientId: string,
    next: AgentInputQueuedMessage,
  ): AgentInputProjection {
    return this.updateContentWithResult(sessionId, clientId, next).projection;
  }

  updateContentWithResult(
    sessionId: string,
    clientId: string,
    next: AgentInputQueuedMessage,
    finalizeUpdatedMessage?: (
      updated: AgentInputQueuedMessage,
      previous: AgentInputQueuedMessage,
    ) => AgentInputQueuedMessage,
    attachmentEditApproval?: unknown,
  ): { projection: AgentInputProjection; updated: boolean } {
    if (!next.text.trim() && !(next.files && next.files.length > 0)) {
      return { projection: this.getProjection(sessionId), updated: false };
    }
    const state = this.getState(sessionId);
    if (state.pendingEdits.has(clientId) || state.steeringQueueClientIds.includes(clientId) || this.isInFlightPeerSteer(sessionId, clientId)) {
      return { projection: this.getProjection(sessionId), updated: false };
    }
    const index = state.pendingQueue.findIndex((entry) => entry.clientId === clientId);
    if (index < 0) return { projection: this.getProjection(sessionId), updated: false };
    const current = state.pendingQueue[index];
    if (isUncertainIsolatedQueueItem(current)) return { projection: this.getProjection(sessionId), updated: false };
    const updated = updateQueuedMessageContent(current, next, attachmentEditApproval);
    assertSharedTaskQueueMutation(getDeviceLinkInvokeContext()?.sharedTask, sessionId, 'input.edit', current);
    const nextQueue = [...state.pendingQueue];
    nextQueue[index] = this.preserveRestoredQueueProvenance(current, finalizeQueueContent(current, updated, finalizeUpdatedMessage));
    state.pendingQueue = nextQueue;
    this.emit(sessionId);
    return { projection: this.getProjection(sessionId), updated: true };
  }

  private hasCodexAccountReadRetry(item: AgentInputQueuedMessage): boolean {
    return this.codexAccountReadRetries.has(item) || this.unverifiedCodexAccountReadRetries.has(item);
  }

  private isUnverifiedCodexAccountReadRetry(item: AgentInputQueuedMessage | undefined): boolean {
    return item !== undefined && this.unverifiedCodexAccountReadRetries.has(item) && !this.codexAccountReadRetries.has(item);
  }

  private rememberUnverifiedCodexAccountReadRetry(item: AgentInputQueuedMessage): void {
    if (!this.codexAccountReadRetries.has(item)) this.unverifiedCodexAccountReadRetries.add(item);
  }

  private rememberCodexAccountReadRetry(item: AgentInputQueuedMessage, retry: CodexAccountReadRetry): void {
    this.unverifiedCodexAccountReadRetries.delete(item);
    const retries = this.codexAccountReadRetries.get(item) ?? new Map<string, CodexAccountReadRetry>();
    if (!retries.has(retry.identity.providerId)) this.codexAccountReadRetries.set(item, retries.set(retry.identity.providerId, retry));
  }

  isAwaitingCodexAccount(sessionId: string, source: CodexAccountSource): boolean {
    const state = this.states.get(sessionId);
    if (!state) return false;
    const { activeTurn, recovery } = state;
    const stopped = recovery !== null && !this.queueHeadWaits.has(recovery);
    const item = activeTurn
      ? activeTurn.dispatchLifecycle === 'dispatched' ? undefined : activeTurn.item
      : stopped ? undefined : this.drainQueueHead(sessionId, state);
    const retries = item && this.codexAccountReadRetries.get(item);
    return !!retries && [...retries.keys()].some(providerId => isLocalCodexSource(source, providerId));
  }

  private preserveCodexAccountReadRetry(current: AgentInputQueuedMessage | undefined, replacement: AgentInputQueuedMessage): void {
    if (current?.clientId !== replacement.clientId) return;
    for (const retry of this.codexAccountReadRetries.get(current)?.values() ?? []) this.rememberCodexAccountReadRetry(replacement, retry);
    if (this.unverifiedCodexAccountReadRetries.has(current)) this.rememberUnverifiedCodexAccountReadRetry(replacement);
    if (this.explicitlyResumedUnverifiedCodex.has(current)) this.explicitlyResumedUnverifiedCodex.add(replacement);
  }

  private preserveRestoredQueueProvenance(current: AgentInputQueuedMessage, replacement: AgentInputQueuedMessage): AgentInputQueuedMessage {
    const retry = this.localAcpStartupRetries.get(current);
    if (retry && current !== replacement) this.queueHeadWaits.delete(retry);
    const requiresPersistence = requiresOrcaReportPersistence(current);
    delete replacement.orcaReportDelivery;
    if (requiresPersistence) replacement.orcaReportDeliveryFence = true;
    else delete replacement.orcaReportDeliveryFence;
    if (current.durableDelivery) replacement.durableDelivery = current.durableDelivery;
    const deliveryIds = [...new Set([...(current.mergedDeliveryClientIds ?? []), ...(replacement.mergedDeliveryClientIds ?? [])])];
    if (deliveryIds.length) replacement.mergedDeliveryClientIds = deliveryIds;
    if (current.clientId === replacement.clientId) {
      if (this.freshSessionInputs.has(current)) this.freshSessionInputs.add(replacement);
      if (current.orcaPeerDelivery) replacement.orcaPeerDelivery = { ...current.orcaPeerDelivery };
      this.preserveCodexAccountReadRetry(current, replacement);
      const batchPhase = this.orcaBatchDispatch.get(current);
      if (batchPhase) {
        this.orcaBatchDispatch.set(replacement, batchPhase);
        replacement.hostAcceptedAtMs = current.hostAcceptedAtMs;
        if (this.restoredUnconfirmedBatch.has(current)) this.restoredUnconfirmedBatch.add(replacement);
      }
      const routeWait = this.botRouteIdleWaits.get(current);
      if (routeWait) this.botRouteIdleWaits.set(replacement, routeWait);
      const refreshWait = this.botCapabilityRefreshWaits.get(current);
      if (refreshWait) this.botCapabilityRefreshWaits.set(replacement, refreshWait);
      if (this.restoredQueueItems.has(current)) this.restoredQueueItems.add(replacement);
      const manualOrigin = this.manualUiInputs.get(current);
      if (manualOrigin && isManualUiOrigin(replacement.origin) && !syntheticTriggerKind(replacement.text)) {
        this.manualUiInputs.set(replacement, manualOrigin);
      }
      if (this.ownerManualCompanionFailoverItems.has(current) && !replacement.sharedTaskAuthor) {
        this.ownerManualCompanionFailoverItems.add(replacement);
      }
      replacement.retrySourceClientId = current.retrySourceClientId;
      replacement.replayOf = current.replayOf;
      preservePersistedAttachmentOrigins(current, replacement);
    }
    return replacement;
  }

  replaceQueuedMessage(
    sessionId: string,
    clientId: string,
    next: AgentInputQueuedMessage,
  ): boolean {
    if (next.clientId !== clientId || next.chatMessage.clientId !== clientId) return false;
    const state = this.getState(sessionId);
    if (state.steeringQueueClientIds.includes(clientId) || this.isInFlightPeerSteer(sessionId, clientId)) return false;
    const index = state.pendingQueue.findIndex((q) => q.clientId === clientId);
    if (index < 0) return false;
    const current = state.pendingQueue[index];
    if (!current || isUncertainIsolatedQueueItem(current)) return false;
    const replacement = { ...stripHostOwnedQueueMarkers(next) };
    if (current.hostAcceptedAtMs === undefined) delete replacement.hostAcceptedAtMs;
    else replacement.hostAcceptedAtMs = current.hostAcceptedAtMs;
    if (current.held === true) replacement.held = true;
    const nextQueue = [...state.pendingQueue];
    nextQueue[index] = this.preserveRestoredQueueProvenance(current, replacement);
    state.pendingQueue = nextQueue;
    this.emit(sessionId);
    return true;
  }

  mergeManualQueue(sessionId: string, clientIds: string[]): AgentInputProjection {
    const state = this.getState(sessionId);
    if (state.queueAbortPending || state.executionPausedByOwner || state.queueInteractionLocks.some(lock => lock !== 'execution-pause' || !state.executionPauseWriteHolders) ||
        clientIds.some(id => state.queueEditLocks.has(id) || state.uncertainDeliveryClientId === id ||
          this.isInFlightPeerSteer(sessionId, id) ||
          state.pendingQueue.some(item => item.clientId === id && isUncertainIsolatedQueueItem(item)) ||
          state.activeTurn?.item?.clientId === id || state.directSteeringItems.some(item => item.clientId === id))) {
      throw new Error('Queue items are busy');
    }
    const result = this.mergeQueuedMessagesAtomically(sessionId, clientIds, mergeManualQueueContent, true);
    if (!result.merged) throw new Error('Queue items cannot be merged');
    return result.projection;
  }

  mergeQueuedMessagesAtomically(
    sessionId: string,
    clientIds: readonly string[],
    buildReplacement: (
      targets: readonly AgentInputQueuedMessage[],
    ) => AgentInputQueuedMessage | null,
    transferAttachments = false,
  ): { merged: boolean; projection: AgentInputProjection } {
    const state = this.getState(sessionId);
    if (clientIds.length < 2 || new Set(clientIds).size !== clientIds.length) {
      return { merged: false, projection: this.getProjection(sessionId) };
    }
    if (
      clientIds.some(
        (id) =>
          state.pendingEdits.has(id)
          || state.queueEditLocks.has(id)
          || state.steeringQueueClientIds.includes(id)
          || state.uncertainDeliveryClientId === id
          || (this.inFlightPeerSteerClientIds.get(sessionId)?.has(id) ?? false),
      )
    ) {
      return { merged: false, projection: this.getProjection(sessionId) };
    }
    const firstIndex = state.pendingQueue.findIndex((item) => item.clientId === clientIds[0]);
    if (firstIndex < 0) {
      return { merged: false, projection: this.getProjection(sessionId) };
    }
    const targets = Array.from(clientIds, (_, offset) => state.pendingQueue[firstIndex + offset]) as Array<
      AgentInputQueuedMessage | undefined
    >;
    if (targets.some((item, offset) => !item || item.clientId !== clientIds[offset])) {
      return { merged: false, projection: this.getProjection(sessionId) };
    }
    const presentTargets = targets as AgentInputQueuedMessage[];
    if (presentTargets.some(item => this.blocksCombinedQueueDispatch(item))) {
      return { merged: false, projection: this.getProjection(sessionId) };
    }
    const replacement = buildReplacement(presentTargets);
    const survivor = presentTargets[0];
    if (
      !replacement ||
      !survivor ||
      replacement.clientId !== survivor.clientId ||
      replacement.chatMessage.clientId !== survivor.clientId
    ) {
      return { merged: false, projection: this.getProjection(sessionId) };
    }
    const reconnectTarget = this.localSessionReconnectTargets.get(survivor);
    if (reconnectTarget && presentTargets.every(item => this.localSessionReconnectTargets.get(item) === reconnectTarget)) {
      this.localSessionReconnectTargets.set(replacement, reconnectTarget);
    } else {
      this.localSessionReconnectTargets.delete(replacement);
    }

    if (survivor.hostAcceptedAtMs === undefined) delete replacement.hostAcceptedAtMs;
    else replacement.hostAcceptedAtMs = survivor.hostAcceptedAtMs;

    const removed = presentTargets.slice(1);
    const mergedDeliveryIds = [...new Set(presentTargets.flatMap(item => [
      ...(item.mergedDeliveryClientIds ?? []),
      ...(item !== survivor && (item.durableDelivery || isOrcaPeerDeliveryItem(item)) ? [item.clientId] : []),
    ]))];
    const hasDurableDeliveryTarget = presentTargets.some(item => item.durableDelivery === true);
    if (mergedDeliveryIds.length) replacement.mergedDeliveryClientIds = [...new Set([
      ...(replacement.mergedDeliveryClientIds ?? []), ...mergedDeliveryIds,
    ])].filter(id => id !== replacement.clientId);
    if (mergedDeliveryIds.length && hasDurableDeliveryTarget) replacement.durableDelivery = true;
    if (presentTargets.some(item => isOrcaPeerDeliveryItem(item)) && replacement.mergedDeliveryClientIds?.length) {
      for (const absorbedId of replacement.mergedDeliveryClientIds) {
        state.mergedPeerTargets.set(absorbedId, replacement.clientId);
      }
    }
    state.pendingQueue = [
      ...state.pendingQueue.slice(0, firstIndex),
      this.preserveRestoredQueueProvenance(survivor, replacement),
      ...state.pendingQueue.slice(firstIndex + presentTargets.length),
    ];
    const removedIds = new Set(removed.map((item) => item.clientId));
    state.recentEnqueuedClientIds = state.recentEnqueuedClientIds.filter(
      (id) => !removedIds.has(id),
    );
    for (const id of removedIds) state.queueEditLocks.delete(id);
    for (const item of removed) {
      if (transferAttachments) this.deps.transferQueueAttachments?.(sessionId, item.clientId, survivor.clientId);
      this.removePendingCompactWaitClientId(state, item.clientId);
      if (replacement.mergedDeliveryClientIds?.length) {
        this.discardQueuedMessage(sessionId, item, { mergedInto: replacement.clientId });
      } else this.discardQueuedMessage(sessionId, item);
    }
    this.emit(sessionId);
    this.scheduleDrain(sessionId, 'merge-queued-messages');
    this.scheduleExternalTurnRetryIfNeeded(sessionId, state, 'merge-queued-messages');
    return { merged: true, projection: this.getProjection(sessionId) };
  }

  mergePeerQueuedMessages(
    sessionId: string,
    params: {
      callerSessionId: string;
      clientIds: readonly string[];
      message: string;
      expectedLinkEpoch?: number;
      lockSurvivorEditLockId?: string;
    },
  ): MergePeerQueuedMessagesResult {
    if (!this.peerCollabEnabled()) {
      return { ok: false, reason: 'PEER_COLLAB_DISABLED', projection: this.getProjection(sessionId) };
    }
    const content = params.message.trim();
    if (!content) {
      return { ok: false, reason: 'EMPTY_MESSAGE', projection: this.getProjection(sessionId) };
    }
    if (params.clientIds.length < 2 || new Set(params.clientIds).size !== params.clientIds.length) {
      return { ok: false, reason: 'TOO_FEW_ITEMS', projection: this.getProjection(sessionId) };
    }
    const state = this.getState(sessionId);
    const activeItems = state.activeTurn?.batchItems ?? (state.activeTurn?.item ? [state.activeTurn.item] : []);
    if (
      state.queueAbortPending
      || state.executionPausedByOwner
      || params.clientIds.some(
        (id) =>
          state.pendingEdits.has(id)
          || state.queueEditLocks.has(id)
          || state.steeringQueueClientIds.includes(id)
          || this.isInFlightPeerSteer(sessionId, id)
          || activeItems.some((item) => item.clientId === id)
          || state.directSteeringItems.some((item) => item.clientId === id),
      )
    ) {
      return { ok: false, reason: 'BUSY', projection: this.getProjection(sessionId) };
    }
    if (params.clientIds.some((id) => state.uncertainDeliveryClientId === id)) {
      return { ok: false, reason: 'UNCERTAIN_ITEM', projection: this.getProjection(sessionId) };
    }
    const firstIndex = state.pendingQueue.findIndex((item) => item.clientId === params.clientIds[0]);
    if (firstIndex < 0) {
      return { ok: false, reason: 'NOT_ADJACENT', projection: this.getProjection(sessionId) };
    }
    const targets: AgentInputQueuedMessage[] = [];
    for (let offset = 0; offset < params.clientIds.length; offset += 1) {
      const candidate = state.pendingQueue[firstIndex + offset];
      if (!candidate || candidate.clientId !== params.clientIds[offset]) {
        return { ok: false, reason: 'NOT_ADJACENT', projection: this.getProjection(sessionId) };
      }
      targets.push(candidate);
    }
    const verdict = validatePeerQueueMerge(targets, {
      callerSessionId: params.callerSessionId,
      expectedLinkEpoch: params.expectedLinkEpoch,
    });
    if (!verdict.ok) {
      return { ok: false, reason: verdict.reason, projection: this.getProjection(sessionId) };
    }
    const originalTargets = targets.slice();
    const previousMergedPeerTargets = new Map<string, string | undefined>();
    for (const absorbedId of verdict.mergedClientIds) {
      previousMergedPeerTargets.set(absorbedId, state.mergedPeerTargets.get(absorbedId));
    }
    const lockId = params.lockSurvivorEditLockId;
    const lockHolder = lockId ? JSON.stringify([getDeviceLinkInvokeContext()?.controllerDeviceId, lockId]) : null;
    const merged = this.mergeQueuedMessagesAtomically(
      sessionId,
      params.clientIds,
      (presentTargets) => {
        const survivor = presentTargets[0]!;
        const mergedFiles = presentTargets.flatMap((item) => item.files ?? []);
        const mergedImages = presentTargets.flatMap((item) => item.chatMessage.images ?? []);
        const mergedChatFiles = presentTargets.flatMap((item) => item.chatMessage.files ?? []);
        const nextSurvivor: AgentInputQueuedMessage = {
          ...survivor,
          ...(mergedFiles.length > 0 ? { files: mergedFiles } : {}),
          chatMessage: {
            ...survivor.chatMessage,
            ...(mergedImages.length > 0 ? { images: mergedImages } : {}),
            ...(mergedChatFiles.length > 0 ? { files: mergedChatFiles } : {}),
          },
        };
        const rebuilt = rebuildQueuedOrcaPeerMessage(nextSurvivor, content);
        for (const target of presentTargets) this.preserveCodexAccountReadRetry(target, rebuilt);
        if (lockHolder) {
          const holders = state.queueEditLocks.get(rebuilt.clientId) ?? new Set<string>();
          holders.add(lockHolder);
          state.queueEditLocks.set(rebuilt.clientId, holders);
        }
        return rebuilt;
      },
      true,
    );
    if (!merged.merged) {
      if (lockHolder) {
        const holders = state.queueEditLocks.get(params.clientIds[0]!);
        holders?.delete(lockHolder);
        if (holders && !holders.size) state.queueEditLocks.delete(params.clientIds[0]!);
      }
      return { ok: false, reason: 'BUSY', projection: merged.projection };
    }
    const survivorId = params.clientIds[0]!;
    const rollback = lockHolder
      ? () => {
          const latest = this.getState(sessionId);
          const idx = latest.pendingQueue.findIndex((item) => item.clientId === survivorId);
          if (idx >= 0) {
            latest.pendingQueue = [
              ...latest.pendingQueue.slice(0, idx),
              ...originalTargets,
              ...latest.pendingQueue.slice(idx + 1),
            ];
          }
          for (const [absorbedId, previousTarget] of previousMergedPeerTargets.entries()) {
            if (previousTarget === undefined) {
              latest.mergedPeerTargets.delete(absorbedId);
            } else {
              latest.mergedPeerTargets.set(absorbedId, previousTarget);
            }
          }
          const holders = latest.queueEditLocks.get(survivorId);
          holders?.delete(lockHolder);
          if (holders && !holders.size) latest.queueEditLocks.delete(survivorId);
          this.emit(sessionId);
        }
      : undefined;
    return {
      ok: true,
      survivorClientId: survivorId,
      mergedClientIds: verdict.mergedClientIds,
      projection: merged.projection,
      ...(rollback ? { rollback } : {}),
    };
  }

  updatePeerQueuedMessageText(
    sessionId: string,
    clientId: string,
    text: string,
    revision?: number,
  ): boolean {
    const state = this.getState(sessionId);
    if (state.steeringQueueClientIds.includes(clientId) || this.isInFlightPeerSteer(sessionId, clientId)) {
      return false;
    }
    const idx = state.pendingQueue.findIndex((item) => item.clientId === clientId && isOrcaPeerDeliveryItem(item));
    if (idx < 0) return false;
    const current = state.pendingQueue[idx]!;
    const rebuilt = rebuildQueuedOrcaPeerMessage(current, text);
    this.preserveCodexAccountReadRetry(current, rebuilt);
    if (revision !== undefined && rebuilt.orcaPeerDelivery) {
      rebuilt.orcaPeerDelivery = { ...rebuilt.orcaPeerDelivery, teamMessageRevision: revision };
    }
    state.pendingQueue = [
      ...state.pendingQueue.slice(0, idx),
      rebuilt,
      ...state.pendingQueue.slice(idx + 1),
    ];
    this.emit(sessionId);
    return true;
  }

  move(sessionId: string, clientId: string, targetIndex: number, anchor?: QueueMoveAnchor): AgentInputProjection {
    const state = this.getState(sessionId);
    if (state.steeringQueueClientIds.includes(clientId) || this.isInFlightPeerSteer(sessionId, clientId)) return this.getProjection(sessionId);
    const fromIndex = state.pendingQueue.findIndex((q) => q.clientId === clientId);
    if (fromIndex < 0) return this.getProjection(sessionId);
    if (isUncertainIsolatedQueueItem(state.pendingQueue[fromIndex])) return this.getProjection(sessionId);
    if (anchor) {
      const before = 'beforeClientId' in anchor;
      const anchorId = before ? anchor.beforeClientId : anchor.afterClientId;
      const anchorIndex = state.pendingQueue.findIndex((q) => q.clientId === anchorId);
      if (anchorIndex === fromIndex) throwIpcError('INVALID_PARAMS', 'a queued input cannot be anchored to itself');
      if (anchorIndex < 0) {
        throwIpcError('PRECONDITION_FAILED', `${QUEUE_MOVE_ANCHOR_STALE}: ${anchorId} is no longer queued`);
      }
      targetIndex = before ? anchorIndex : anchorIndex + 1;
    }
    const next = [...state.pendingQueue];
    const [entry] = next.splice(fromIndex, 1);
    if (!entry) return this.getProjection(sessionId);
    let insertIndex = Math.max(0, Math.min(targetIndex, state.pendingQueue.length));
    if (fromIndex < insertIndex) insertIndex -= 1;
    if (fromIndex === insertIndex) return this.getProjection(sessionId);
    next.splice(insertIndex, 0, entry);
    const previousHead = state.pendingQueue[0];
    const previousDispatchHead = this.drainQueueHead(sessionId, state);
    state.pendingQueue = next;
    const displaced = this.reconcileDisplacedQueueHeadWaits(sessionId, state);
    if (displaced.queueHeadWait) {
      this.scheduleDrain(sessionId, 'account-wait-head-moved');
    }
    if (previousHead !== next[0] || previousDispatchHead !== this.drainQueueHead(sessionId, state)) {
      this.scheduleDrain(sessionId,
        [previousHead, previousDispatchHead].some(row => row && (this.botCapabilityRefreshWaits.has(row) || this.botRouteIdleWaits.has(row)))
          ? 'bot-capability-refresh-head-moved'
          : 'queue-moved');
    }
    if (displaced.credentialSwitchWait) {
      this.scheduleDrain(sessionId, 'credential-switch-wait-displaced');
    }
    this.emit(sessionId);
    this.scheduleExternalTurnRetryIfNeeded(sessionId, state, 'queue-moved');
    return this.getProjection(sessionId);
  }

  setExpanded(sessionId: string, expanded: boolean): AgentInputProjection {
    assertSharedTaskQueueMutation(getDeviceLinkInvokeContext()?.sharedTask, sessionId, 'input.send');
    const state = this.getState(sessionId);
    state.queueExpanded = expanded;
    this.emit(sessionId);
    return this.getProjection(sessionId);
  }

  isPausedForUncertainDelivery(sessionId: string): boolean {
    const state = this.getState(sessionId);
    const clientId = state.uncertainDeliveryClientId;
    const head = this.drainQueueHead(sessionId, state) ?? state.pendingQueue[0];
    return state.queuePaused && (
      (clientId !== null && state.pendingQueue.some((item) => item.clientId === clientId))
      || this.isUnverifiedCodexAccountReadRetry(head)
    );
  }

  hasUncertainPeerSteerItem(sessionId: string, clientId?: string): boolean {
    const state = this.states.get(sessionId);
    if (!state) return false;
    return clientId === undefined
      ? state.pendingQueue.some((item) => isUncertainPeerSteerItem(item))
      : state.pendingQueue.some((item) => item.clientId === clientId && isUncertainPeerSteerItem(item));
  }

  hasUncertainPeerDeliveryItem(sessionId: string, clientId?: string): boolean {
    const state = this.states.get(sessionId);
    if (!state) return false;
    if (clientId === undefined) {
      return state.pendingQueue.some((item) => isUncertainIsolatedQueueItem(item));
    }
    for (const item of state.pendingQueue) {
      if (!isUncertainIsolatedQueueItem(item)) continue;
      const ids = new Set<string>();
      this.collectIsolatableUncertainClientIds(item, ids);
      if (ids.has(clientId)) return true;
    }
    return false;
  }

  getUncertainPeerSteerClientIds(sessionId: string): string[] {
    const state = this.states.get(sessionId);
    if (!state) return [];
    return state.pendingQueue.filter((item) => isUncertainPeerSteerItem(item)).map((item) => item.clientId);
  }

  async reconcileUncertainPeerSteer(
    sessionId: string,
    receipt: UncertainPeerSteerConfirmation,
  ): Promise<ReconcileUncertainPeerSteerResult> {
    const state = this.getState(sessionId);
    while (true) {
      const existingInFlight = state.reconcilingPeerClientIds.get(receipt.clientId);
      if (!existingInFlight) break;
      const first = await existingInFlight;
      if (first.applied) return { applied: false, reason: 'already-settled' };
    }
    const task = this.reconcileUncertainPeerSteerSingleFlight(sessionId, receipt);
    state.reconcilingPeerClientIds.set(receipt.clientId, task);
    try {
      return await task;
    } finally {
      if (state.reconcilingPeerClientIds.get(receipt.clientId) === task) {
        state.reconcilingPeerClientIds.delete(receipt.clientId);
      }
    }
  }

  private async reconcileUncertainPeerSteerSingleFlight(
    sessionId: string,
    receipt: UncertainPeerSteerConfirmation,
  ): Promise<ReconcileUncertainPeerSteerResult> {
    await this.ensureQueueRestored(sessionId).catch(() => undefined);
    const state = this.getState(sessionId);
    const index = state.pendingQueue.findIndex(
      (item) => item.clientId === receipt.clientId && isUncertainPeerSteerItem(item),
    );
    if (index < 0) {
      if (state.settledUncertainPeerClientIds.has(receipt.clientId)) {
        return { applied: false, reason: 'already-settled' };
      }
      const receiptState = await this.probePeerDeliveryReceipt(sessionId, receipt.clientId);
      if (receiptState === 'accepted') {
        state.settledUncertainPeerClientIds.add(receipt.clientId);
        return { applied: false, reason: 'already-settled' };
      }
      if (receiptState === 'removed') return { applied: false, reason: 'already-removed' };
      if (receiptState === 'read-error') return { applied: false, reason: 'durable-receipt-unavailable' };
      return { applied: false, reason: 'not-found' };
    }
    const item = state.pendingQueue[index]!;
    const peer = item.orcaPeerDelivery!;
    const storedHasUuid = typeof peer.steerMessageUuid === 'string' && peer.steerMessageUuid.length > 0;
    const storedHasInstance = typeof peer.steerSessionInstanceId === 'string' && peer.steerSessionInstanceId.length > 0;
    const storedHasTurn = typeof peer.steerTurnGeneration === 'number';
    const receiptHasUuid = typeof receipt.messageUuid === 'string' && receipt.messageUuid.length > 0;
    const receiptHasTurn = typeof receipt.turnGeneration === 'number';
    if ((!storedHasUuid && !storedHasTurn) || (!receiptHasUuid && !receiptHasTurn)) {
      return { applied: false, reason: 'correlation-unavailable' };
    }
    if (storedHasTurn && receipt.turnGeneration !== peer.steerTurnGeneration) {
      return { applied: false, reason: 'turn-mismatch' };
    }
    if (storedHasInstance && receipt.sessionInstanceId !== peer.steerSessionInstanceId) {
      return { applied: false, reason: 'instance-mismatch' };
    }
    if (storedHasUuid ? receipt.messageUuid !== peer.steerMessageUuid : receiptHasUuid) {
      return { applied: false, reason: 'uuid-mismatch' };
    }
    const existingState = await this.probePeerDeliveryReceipt(sessionId, receipt.clientId);
    if (existingState === 'unconfigured' || existingState === 'read-error') {
      return { applied: false, reason: 'durable-receipt-unavailable' };
    }
    if (existingState === 'removed') {
      return { applied: false, reason: 'already-removed' };
    }
    if (existingState === 'absent') {
      const sdkSessionId = await this.deps.getSdkSessionId(sessionId).catch(() => undefined);
      try {
        await this.deps.createUserMessage(
          sessionId,
          {
            clientId: item.clientId,
            role: 'user',
            content: item.persistedContent,
            agentMeta: {
              ...(receipt.messageUuid ?? peer.steerMessageUuid
                ? { uuid: receipt.messageUuid ?? peer.steerMessageUuid }
                : {}),
              ...(item.origin ? { origin: item.origin } : {}),
              ...(sdkSessionId ? { sdkSessionId } : {}),
              delivery: 'steer',
            } as never,
          },
          {
            shouldBroadcast: () => this.states.get(sessionId) === state,
            expectedClearBoundaryMs: state.clearBoundaryMs,
            skipTurnLifecycle: true,
          },
        );
      } catch (err) {
        log.warn('reconcileUncertainPeerSteer failed to persist durable receipt', {
          sessionId,
          clientId: item.clientId,
          error: errorMessage(err),
        });
        return { applied: false, reason: 'durable-receipt-unavailable' };
      }
      const verified = await this.probePeerDeliveryReceipt(sessionId, receipt.clientId);
      if (verified !== 'accepted') {
        return { applied: false, reason: 'durable-receipt-unavailable' };
      }
    }
    const latest = this.getState(sessionId);
    if (!latest.pendingQueue.some((queued) => queued.clientId === receipt.clientId && isUncertainPeerSteerItem(queued))) {
      latest.settledUncertainPeerClientIds.add(receipt.clientId);
      return { applied: false, reason: 'already-settled' };
    }
    latest.pendingQueue = latest.pendingQueue.filter((queued) => queued.clientId !== receipt.clientId);
    if (
      latest.activeTurn?.item?.clientId === receipt.clientId
      && latest.activeTurn.delivery === 'steer'
      && (!peer.steerMessageUuid || latest.activeTurn.messageUuid === peer.steerMessageUuid)
    ) {
      latest.activeTurn.persisted = true;
    }
    latest.queueEditLocks.delete(receipt.clientId);
    this.removePendingCompactWaitClientId(latest, receipt.clientId);
    latest.settledUncertainPeerClientIds.add(receipt.clientId);
    this.rememberEnqueuedClientId(latest, receipt.clientId);
    this.emit(sessionId);
    await this.deps.awaitQueuePersistence?.(sessionId);
    await Promise.resolve(this.deps.onPeerSteerReconciled?.(sessionId, item)).catch(() => undefined);
    return { applied: true, clientId: receipt.clientId, status: 'confirmed' };
  }

  isExecutionPaused(sessionId: string): boolean {
    return this.getState(sessionId).queueInteractionLocks.includes('execution-pause');
  }

  setExecutionPaused(sessionId: string, paused: boolean): void {
    const state = this.getState(sessionId);
    state.executionPausedByOwner = paused;
    this.syncExecutionPauseLock(sessionId, state, paused);
  }

  setInputWritePause(sessionId: string, active: boolean): void {
    const state = this.getState(sessionId);
    state.executionPauseWriteHolders = Math.max(
      0,
      state.executionPauseWriteHolders + (active ? 1 : -1),
    );
    this.syncExecutionPauseLock(sessionId, state, active);
  }

  private syncExecutionPauseLock(
    sessionId: string,
    state: SessionInputState,
    abortWhenPausing: boolean,
  ): void {
    const held = state.executionPausedByOwner || state.executionPauseWriteHolders > 0;
    this.setInteractionLock(sessionId, 'execution-pause', held, { preserveOnStop: true });
    if (held && abortWhenPausing) this.abortSteerTransactions(sessionId);
  }

  setInteractionLock(
    sessionId: string,
    lockId: string,
    locked: boolean,
    opts?: { preserveOnStop?: boolean },
  ): AgentInputProjection {
    const state = this.getState(sessionId);
    updateInteractionLock(state, lockId, locked, opts?.preserveOnStop);
    this.emit(sessionId);
    if (!locked) {
      this.scheduleDrain(sessionId, 'interaction-unlock');
      this.scheduleExternalTurnRetryIfNeeded(sessionId, state, 'interaction-unlock');
    }
    return this.getProjection(sessionId);
  }

  onInteractionResolved(sessionId: string): void {
    const state = this.getState(sessionId);
    this.scheduleDrain(sessionId, 'interaction-resolved');
    this.scheduleExternalTurnRetryIfNeeded(sessionId, state, 'interaction-resolved');
  }

  private isQueueItemEditLocked(state: SessionInputState, id: string): boolean {
    return state.pendingEdits.has(id) || state.queueEditLocks.has(id);
  }

  async acquirePendingEdit(sessionId: string, clientId: string, holder: QueueEditHolder,
    expected?: { itemInstance: string; revision: number }): Promise<QueueEditHandle> {
    const state = this.getState(sessionId);
    const item = state.pendingQueue.find(row => row.clientId === clientId);
    if (!item || !this.isQueueRestored(sessionId) || state.steeringQueueClientIds.includes(clientId)
      || this.isInFlightPeerSteer(sessionId, clientId)
      || isSchedulerManagedInput(item) || isRemoteExecBackgroundWakeupClientId(clientId)) {
      throw new Error('Queue item is unavailable for editing');
    }
    const entry = state.pendingEdits.get(clientId) ?? {};
    const current = entry.snapshot;
    const previous = current?.holders.find(h => sameEditDocument(h, holder));
    if (expected && (expected.itemInstance !== current?.itemInstance || expected.revision !== (previous?.revision ?? current?.revision))) {
      throw new Error('Queue edit is stale');
    }
    if (previous && entry.restored && !expected) throw new Error('Reconfirm the original queue item');
    if (previous && (previous.acquisition !== holder.acquisition || previous.revision !== holder.revision)) {
      throw new Error('Queue edit holder changed');
    }
    const acceptedHolder = previous ?? { ...holder };
    const edit = {
      itemInstance: current?.itemInstance ?? crypto.randomUUID(),
      revision: current?.revision ?? 1,
      holders: previous ? current!.holders : [...(current?.holders ?? []), acceptedHolder],
    };
    if ((!previous && edit.revision !== holder.revision) || !isQueueEditConfirmation(edit)) throw new Error('Invalid queue edit');
    entry.snapshot = edit;
    state.pendingEdits.set(clientId, entry);
    this.emitProjection(sessionId);
    await this.commitPendingEdit(sessionId, clientId, entry);
    const lease = this.editLeases.get(acceptedHolder) ?? crypto.randomUUID();
    this.editLeases.set(acceptedHolder, lease);
    return { instance: this.projectionHost, lease, itemInstance: edit.itemInstance, holder: { ...acceptedHolder } };
  }

  async confirmPendingEdit(sessionId: string, clientId: string, handle: QueueEditHandle,
    savedText: string | undefined): Promise<void> {
    const state = this.getState(sessionId);
    const entry = state.pendingEdits.get(clientId);
    const edit = entry?.snapshot;
    const holder = edit?.holders.find(h => sameEditDocument(h, handle.holder) && h.acquisition === handle.holder.acquisition);
    if (!entry || !edit || !holder || !handle.lease || handle.lease !== this.editLeases.get(holder) || handle.instance !== this.projectionHost || handle.itemInstance !== edit.itemInstance
      || (savedText !== undefined && holder.revision !== edit.revision)) throw new Error('Queue edit is stale');
    const index = state.pendingQueue.findIndex(item => item.clientId === clientId);
    const before = state.pendingQueue[index];
    if (!before || state.steeringQueueClientIds.includes(clientId) || this.isInFlightPeerSteer(sessionId, clientId)) throw new Error('Queue edit was superseded');
    let replacement: AgentInputQueuedMessage | undefined;
    if (savedText !== undefined) {
      if (!savedText.trim()) throw new Error('Edited queue text is empty');
      replacement = updateQueuedMessageText(before, savedText);
      this.deps.assertQueuedInputAdmissible?.(replacement);
      state.pendingQueue[index] = this.preserveRestoredQueueProvenance(before, replacement);
    }
    const remaining = edit.holders.filter(h => h !== holder);
    const revision = edit.revision + (replacement ? 1 : 0);
    entry.snapshot = remaining.length ? { ...edit, revision, holders: remaining } : undefined;
    try {
      await this.commitPendingEdit(sessionId, clientId, entry);
    } catch (error) {
      if (state.pendingEdits.get(clientId) === entry) {
        entry.snapshot = edit;
        if (replacement) {
          const replaced = state.pendingQueue.indexOf(replacement);
          if (replaced >= 0) state.pendingQueue[replaced] = before;
        }
        this.maybePersistQueueSnapshot(sessionId);
      }
      throw error;
    }
    if (!entry.snapshot) state.pendingEdits.delete(clientId);
    this.emit(sessionId);
    this.scheduleDrain(sessionId, 'edit-confirmed');
  }

  private async commitPendingEdit(sessionId: string, clientId: string, entry: { snapshot?: QueueEditConfirmation }): Promise<void> {
    if (!this.deps.persistQueueSnapshot || !this.deps.loadQueueSnapshot) throw new Error('Queue edit persistence unavailable');
    const expected = entry.snapshot;
    const load = this.deps.loadQueueSnapshot;
    const verify = async () => {
      const snapshot = await load(sessionId);
      const saved = (Array.isArray(snapshot) ? snapshot : snapshot.items).find(row => row.clientId === clientId) as SnapshotQueueItem | undefined;
      return !!saved && this.states.get(sessionId)?.pendingEdits.get(clientId) === entry
        && entry.snapshot === expected && JSON.stringify(saved.pendingEdit) === JSON.stringify(expected);
    };
    this.lastQueueSnapshotJson.delete(sessionId);
    await this.maybePersistQueueSnapshot(sessionId, verify);
    if (this.states.get(sessionId)?.pendingEdits.get(clientId) !== entry || entry.snapshot !== expected) {
      throw new Error('Queue edit superseded');
    }
  }

  setEditLock(
    sessionId: string, clientId: string, locked: boolean, options?: unknown,
  ): AgentInputProjection & { editLockId?: string } {
    const state = this.getState(sessionId);
    const caller = getDeviceLinkInvokeContext();
    const item = state.pendingQueue.find((row) => row.clientId === clientId);
    assertSharedTaskQueueMutation(caller?.sharedTask, sessionId, 'input.edit', item);
    const editLockId = options && typeof options === 'object' && 'editLockId' in options
      ? options.editLockId : undefined;
    if (editLockId !== undefined && (typeof editLockId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(editLockId))) {
      throwIpcError('INVALID_PARAMS', 'Invalid queue edit lock id');
    }
    const holder = editLockId ? JSON.stringify([caller?.controllerDeviceId, editLockId]) : '';
    const holders = state.queueEditLocks.get(clientId) ?? new Set<string>();
    if (locked) {
      if (
        editLockId
        && (!item || state.steeringQueueClientIds.includes(clientId) || this.isInFlightPeerSteer(sessionId, clientId))
      ) {
        throwIpcError('PRECONDITION_FAILED', 'Queued message is no longer editable');
      }
      if (!editLockId && (state.steeringQueueClientIds.includes(clientId) || this.isInFlightPeerSteer(sessionId, clientId))) {
        return this.getProjection(sessionId);
      }
      holders.add(holder);
      state.queueEditLocks.set(clientId, holders);
    } else {
      if (!holders.delete(holder)) return this.getProjection(sessionId);
      if (!holders.size) state.queueEditLocks.delete(clientId);
    }
    this.emit(sessionId);
    if (!locked && !holders.size) {
      this.scheduleDrain(sessionId, 'edit-unlock');
      this.scheduleExternalTurnRetryIfNeeded(sessionId, state, 'edit-unlock');
    }
    const projection = this.getProjection(sessionId);
    return locked && editLockId ? { ...projection, editLockId } : projection;
  }

  confirmClearBoundaryPersisted(sessionId: string, at: number): void {
    const pending = this.pendingClears.get(sessionId);
    if (!pending || pending.clearBoundaryMs === null || at < pending.clearBoundaryMs) return;
    this.pendingClears.delete(sessionId);
    if (!this.states.has(sessionId)) this.rememberEvictedBoundary(sessionId, pending);
  }

  clearSession(
    sessionId: string,
    clearedAt: string | number = Date.now(),
    options?: { persistencePending?: boolean },
  ): AgentInputProjection {
    this.deps.noteSessionClearBoundary?.(sessionId, clearedAt);
    const prev = this.getState(sessionId);
    this.revokeOwnerManualCompanionFailover(prev);
    this.supersedePendingAutoResumeRecoveries(sessionId);
    const clearBoundaryMs = nextSessionClearBoundary(prev.clearBoundaryMs, clearedAt);
    if (options?.persistencePending) {
      this.pendingClears.set(sessionId, {
        generation: prev.generation + 1, clearBoundaryMs, fencedStaleTerminal: prev.fencedStaleTerminal,
      });
    }
    this.clearAbortReconcileRetry(prev);
    this.clearSessionRunningRetry(prev);
    this.clearCredentialSwitchWait(prev);
    this.cancelRemoteStartupLease(prev, { clearProjection: true });
    this.clearPendingExternalTerminalDone(prev);
    this.abortInputBoundary(sessionId);
    this.abortSteerTransactions(sessionId);
    this.lastDrainBlockedInfo.delete(sessionId);
    for (const item of prev.pendingQueue) {
      this.discardQueuedMessage(sessionId, item);
    }
    for (const { item } of prev.unsentInputs.values()) this.discardUnsentInput(sessionId, prev, item);
    this.cancelPreSendActiveTurn(sessionId, prev, false);
    this.restoredQueueSessions.add(sessionId);
    this.states.set(
      sessionId,
      createInitialInputState(prev.generation + 1, clearBoundaryMs, prev.fencedStaleTerminal, prev.settledStop),
    );
    this.emit(sessionId);
    return this.getProjection(sessionId);
  }

  isFencedStaleTerminal(
    sessionId: string,
    meta?: { sessionTurnGeneration?: number; sessionInstanceId?: string },
  ): boolean {
    return isMatchingFencedStaleTerminal(this.inputBoundary(sessionId)?.fencedStaleTerminal ?? null, meta);
  }

  isSettledStoppedTurn(
    sessionId: string,
    meta: { sessionTurnGeneration?: number; sessionInstanceId?: string },
  ): boolean {
    return isMatchingFencedStaleTerminal(this.states.get(sessionId)?.settledStop, meta);
  }

  noteSuppressedTerminalError(
    sessionId: string,
    meta: { generation?: number; reason?: string; instanceId?: string },
  ): void {
    if (typeof meta.generation !== 'number' || typeof meta.reason !== 'string' || meta.reason.length === 0) {
      return;
    }
    const instanceId =
      typeof meta.instanceId === 'string' && meta.instanceId.length > 0
        ? meta.instanceId
        : readSessionInstanceId(this.deps.getTurnSessionIdentity?.(sessionId));
    if (!instanceId) return;
    const state = this.getState(sessionId);
    state.suppressedTerminalError = {
      instanceId,
      generation: meta.generation,
      reason: meta.reason,
    };
  }

  noteProviderInitiatedTurn(sessionId: string, vendorTurnGeneration: number): void {
    const state = this.getState(sessionId);
    const candidate = state.providerContinuationCandidate;
    state.providerContinuationCandidate = undefined;
    if (!candidate || state.activeTurn || state.recovery || state.error || state.queuePaused ||
        state.queueAbortPending || state.pendingQueue.length > 0 ||
        candidate.sessionIdentity !== this.deps.getTurnSessionIdentity?.(sessionId) ||
        candidate.turn.vendorTurnGeneration !== vendorTurnGeneration ||
        candidate.turn.generation !== state.generation ||
        candidate.turn.clearBoundaryMs !== state.clearBoundaryMs) return;
    state.activeTurn = candidate.turn;
  }

  noteHostTurnContinuation(sessionId: string, vendorTurnGeneration: number): void {
    this.yieldSettledStopGeneration(sessionId, vendorTurnGeneration);
    const active = this.getState(sessionId).activeTurn;
    if (!active || !isActiveTurnDispatched(active)) return;
    if (active.vendorTurnGeneration === vendorTurnGeneration) return;
    if (!this.isActiveTurnCurrent(sessionId, active)) return;
    log.info('host turn continuation adopted new vendor generation', {
      sessionId,
      clientId: active.item?.clientId ?? null,
      previousGeneration: active.vendorTurnGeneration,
      vendorTurnGeneration,
    });
    active.preContinuationVendorTurnGeneration = active.vendorTurnGeneration;
    active.vendorTurnGeneration = vendorTurnGeneration;
  }

  noteHostTurnContinuationFailed(
    sessionId: string,
    adoptedVendorTurnGeneration: number,
  ): void {
    const active = this.getState(sessionId).activeTurn;
    if (!active || !isActiveTurnDispatched(active)) return;
    if (active.vendorTurnGeneration !== adoptedVendorTurnGeneration) return;
    if (!this.isActiveTurnCurrent(sessionId, active)) return;
    const previous = active.preContinuationVendorTurnGeneration;
    if (previous === undefined) return;
    active.preContinuationVendorTurnGeneration = undefined;
    if (previous === active.vendorTurnGeneration) return;
    log.info('host turn continuation send failed; restored leftover vendor generation', {
      sessionId,
      clientId: active.item?.clientId ?? null,
      adoptedVendorTurnGeneration,
      restoredGeneration: previous,
    });
    active.vendorTurnGeneration = previous;
  }

  bindErrorPersistId(
    sessionId: string,
    persistId: string,
    message: string,
    opts?: { emit?: boolean },
  ): void {
    const state = this.states.get(sessionId);
    if (!persistId || !message || !state?.error) return;
    const redactedStateError = redactSensitiveText(state.error);
    const redactedMessage = redactSensitiveText(message);
    if (state.error !== message && redactedStateError !== message && redactedStateError !== redactedMessage) return;
    const changed =
      state.errorPersistBinding?.persistId !== persistId ||
      state.errorPersistBinding?.message !== state.error;
    state.errorPersistBinding = { message: state.error, persistId };
    if (opts?.emit && changed) this.emit(sessionId);
  }

  reclaimDiscardedSteers(sessionId: string, messageUuids: readonly string[]): void {
    if (messageUuids.length === 0) return;
    const state = this.states.get(sessionId);
    if (!state) return;
    const requeued: Array<{ item: AgentInputQueuedMessage; uuid: string }> = [];
    for (const uuid of messageUuids) {
      const entry = state.acceptedSteersByUuid.get(uuid);
      if (!entry) continue;
      state.acceptedSteersByUuid.delete(uuid);
      if (
        entry.generation !== state.generation ||
        entry.clearBoundaryMs !== state.clearBoundaryMs
      ) {
        continue;
      }
      if (!state.lastStopPreservedQueue) continue;
      state.retractedSteerUuids.add(uuid);
      state.recentEnqueuedClientIds = state.recentEnqueuedClientIds.filter(
        (id) => id !== entry.item.clientId,
      );
      if (isOrcaPeerDeliveryItem(entry.item)) {
        entry.item.orcaPeerDelivery = {
          ...(entry.item.orcaPeerDelivery ?? {}),
          peerRole: 'peer',
          reclaimedUnconsumedSteer: true,
          reclaimedSteerUuid: uuid,
        };
      }
      requeued.push({ item: entry.item, uuid });
    }
    if (requeued.length === 0) return;
    const existingIds = new Set(state.pendingQueue.map((q) => q.clientId));
    const toPrepend = requeued
      .map((entry) => entry.item)
      .filter((item) => {
        if (existingIds.has(item.clientId)) return false;
        existingIds.add(item.clientId);
        return true;
      });
    if (toPrepend.length > 0) {
      state.pendingQueue = [...toPrepend, ...state.pendingQueue];
    }
    if (state.lastStopPauseQueue) {
      state.queuePaused = true;
      state.queuePausedByRestore = false;
    }
    log.info('reclaimed unconsumed steer(s) into paused queue after stop', {
      sessionId,
      reclaimedCount: requeued.length,
      clientIds: requeued.map((entry) => entry.item.clientId),
      queuePaused: state.queuePaused,
    });
    this.emit(sessionId);
    const reclaimedPeers = requeued.map((entry) => entry.item).filter((item) => isOrcaPeerDeliveryItem(item));
    const shouldRewind = Boolean(this.deps.rewindPersistedUserMessageAfterClear);
    if (shouldRewind || reclaimedPeers.length > 0) {
      const done = (async () => {
        let snapshotPersisted = true;
        if (this.deps.persistQueueSnapshot || this.deps.awaitQueuePersistence) {
          try {
            await this.awaitLatestSnapshotPersistence(sessionId);
          } catch (err) {
            snapshotPersisted = false;
            log.warn('reclaimDiscardedSteers: queue snapshot persistence failed before steer retraction', {
              sessionId,
              error: errorMessage(err),
            });
          }
        }
        if (shouldRewind && snapshotPersisted) {
          await Promise.all(
            requeued.map(({ item, uuid }) =>
              this.deps
                .rewindPersistedUserMessageAfterClear!(sessionId, item.clientId, {
                  discard: true,
                  keepSessionMediaRefs: true,
                  onlySteerUuid: uuid,
                })
                .catch((err) => {
                  log.warn('reclaimDiscardedSteers: rewind persisted user message failed', {
                    sessionId,
                    clientId: item.clientId,
                    error: errorMessage(err),
                  });
                }),
            ),
          );
        }
        for (const item of reclaimedPeers) {
          await Promise.resolve(this.deps.onPeerSteerReclaimed?.(sessionId, item)).catch(() => undefined);
        }
        if (this.states.get(sessionId) === state) this.emit(sessionId);
      })();
      state.pendingSteerRetractions.push(done);
      void done.finally(() => {
        const idx = state.pendingSteerRetractions.indexOf(done);
        if (idx >= 0) state.pendingSteerRetractions.splice(idx, 1);
      });
    }
  }

  onTurnEvent(
    sessionId: string,
    type: 'done' | 'error',
    message?: string,
    signals?: Omit<InterruptedTurnErrorSignals, 'message'>,
    meta?: { sessionTurnGeneration?: number; sessionInstanceId?: string },
  ): void {
    const state = this.getState(sessionId);
    if (this.isFencedStaleTerminal(sessionId, meta)) {
      log.debug('ignored stale terminal after leftover turn reclaim', {
        sessionId,
        type,
        eventGeneration: meta?.sessionTurnGeneration ?? null,
        sessionInstanceId: meta?.sessionInstanceId ?? null,
      });
      return;
    }
    const active = state.activeTurn;
    const errorBesideUnknownOutcome = type === 'error' && !active && this.hasUnknownOutcome(state);
    const lostTurnError = errorBesideUnknownOutcome && this.isLostTurnError(sessionId, state, meta);
    if (errorBesideUnknownOutcome && !lostTurnError) state.recovery = null;
    let directItem: AgentInputQueuedMessage | undefined;
    let directGroupOnlyItem: AgentInputQueuedMessage | undefined;
    let directCanContinue = false;
    let directAcpLeadReceipt: DirectInputReceipt | undefined;
    const runtime = this.deps.getTurnSessionIdentity?.(sessionId);
    if (runtime && meta?.sessionInstanceId && meta.sessionInstanceId === readSessionInstanceId(runtime)) {
      const receipt = this.directInputReceipts.get(runtime);
      if (receipt && receipt.generation === meta.sessionTurnGeneration) {
        this.directInputReceipts.delete(runtime);
        if (!active && !receipt.signal.aborted && !state.queuePaused && !state.queueAbortPending &&
            !state.pendingQueue.length && !state.recovery && type === 'error') {
          const directSignals = { ...signals, message };
          if (receipt.acpLeadTools) {
            const resetAt = readStructuredUsageResetAt(signals);
            if (receipt.acpLeadExecuted && signals?.reason === 'acp-usage-limit' &&
                resetAt !== null && resetAt > Date.now() &&
                receipt.generation === this.deps.getTurnGeneration?.(sessionId) &&
                !this.isExecutionPaused(sessionId) && !state.orcaReportsStopped) {
              directAcpLeadReceipt = receipt;
            }
          } else if (this.providerGroupOnlyDirectInputs.has(receipt.item)) {
            if (receipt.confirmed && isDirectGroupAccountFailure(directSignals)) {
              directGroupOnlyItem = receipt.item;
            }
          } else if (receipt.item.directSessionRecovery) {
            if (isAccountUsageLimitError(directSignals)
              || this.isResumableTurnErrorCandidate(sessionId, message, signals, receipt.item)
              || this.getProviderGroupSwitchCandidate(sessionId, receipt.item, message, signals, false) !== null) {
              directItem = receipt.item;
            } else {
              directCanContinue = true;
            }
          } else if (this.canRecoverDirectWorkerTurn(sessionId, receipt.item, message, signals))
            directItem = receipt.item;
          else directCanContinue = true;
        }
      }
    }
    state.staleLiveIdleSinceMs = null;
    if (
      active &&
      this.shouldIgnoreUnownedTerminal(
        active,
        meta,
        this.readObservedCurrentTurnTerminal(sessionId),
      )
    ) {
      log.warn('ignored terminal that does not belong to leftover activeTurn', {
        sessionId,
        type,
        clientId: active.item?.clientId ?? null,
        boundGeneration: active.vendorTurnGeneration ?? null,
        eventGeneration: meta?.sessionTurnGeneration ?? null,
      });
      this.emit(sessionId);
      return;
    }
    if (active && state.sessionRunningRetryOwnerKey === active) this.clearSessionRunningRetry(state);
    this.clearAbortReconcileRetry(state);
    state.queueAbortPending = false;
    state.abortBoundaryToken = null;
    if (type === 'error') {
      if (lostTurnError) {
        this.emit(sessionId);
        return;
      }
      state.providerContinuationCandidate = undefined;
      if (
        active &&
        state.recovery?.kind === 'queue-head' &&
        (isImageInputUnsupportedError(state.error) || state.error === `provider-rejected-before-dispatch: ${ACP_IMAGE_PROMPT_TOO_LARGE}`)
      ) {
        state.activeTurn = null;
        state.stickyError = null;
        this.emit(sessionId);
        return;
      }
      const steerRecovery = active?.workerRecoverySource;
      const pendingSteerWorkerItem =
        active && !active.persisted && !active.stopped && steerRecovery && !steerRecovery.signal.aborted &&
        runtime === steerRecovery.runtime &&
        meta?.sessionInstanceId && meta.sessionInstanceId === readSessionInstanceId(runtime) &&
        meta.sessionTurnGeneration === active.vendorTurnGeneration &&
        this.canRecoverDirectWorkerTurn(sessionId, steerRecovery.item, message, signals)
          ? steerRecovery.item : undefined;
      const activePastDispatchHooks =
        Boolean(active?.persisted) && active?.dispatchLifecycle !== 'awaiting-dispatch-hooks';
      const activeDispatched = active && isActiveTurnDispatched(active);
      if (active && !activePastDispatchHooks && !pendingSteerWorkerItem && !active.persisting && !activeDispatched) {
        log.warn('stray turn-error ignored for pre-dispatch active turn', {
          sessionId,
          clientId: active.item?.clientId,
          controlKind: active.controlKind,
          dispatchLifecycle: active.dispatchLifecycle,
          persisted: active.persisted,
        });
        this.emit(sessionId);
        return;
      }
      const stoppedByUser = active?.stoppedByUser === true;
      this.tailFailureEpochs.set(state, (this.tailFailureEpochs.get(state) ?? 0) + 1);
      if (runtime && directAcpLeadReceipt) {
        state.error = message ?? state.error;
        setErrorProjectionSignals(state, signals);
        const { item } = directAcpLeadReceipt;
        this.setActiveTurnRecovery(state, item, { persistedFailure: true, failure: { ...signals, message } });
        this.recordAcpTransientFailure(sessionId, item, { ...signals, message }, state.recovery);
        if (state.recovery) this.directAcpLeadRecoveries.set(state.recovery, { runtime, receipt: directAcpLeadReceipt });
        this.markPendingExternalTerminalDone(sessionId, state);
        this.emit(sessionId);
        this.notifyUsageLimitedTurnError(sessionId, item, message, signals);
        return;
      }
      if (directGroupOnlyItem) {
        state.error = message ?? state.error;
        setErrorProjectionSignals(state, signals);
        this.setActiveTurnRecovery(state, directGroupOnlyItem, { failure: { ...signals, message } });
        this.recordAcpTransientFailure(sessionId, directGroupOnlyItem, { ...signals, message }, state.recovery);
        if (state.recovery && isSafetyRefusalTurnFailure(message, signals)) {
          this.safetyRefusalRecoveries.add(state.recovery);
        }
        if (!stoppedByUser && this.tryHoldTurnForSleep(sessionId, state, directGroupOnlyItem, message, signals)) return;
        if (!stoppedByUser) this.holdForProviderGroupSwitch(sessionId, state, directGroupOnlyItem, message, signals);
        if (state.providerGroupSwitchHold) {
          this.markPendingExternalTerminalDone(sessionId, state);
          this.emit(sessionId);
          this.notifyUsageLimitedTurnError(sessionId, directGroupOnlyItem, message, signals);
          return;
        }
        state.recovery = null;
      }
      if (activePastDispatchHooks && active?.item && signals?.reason === TURN_OUTCOME_UNKNOWN_REASON
        && this.reportsUnknownOutcome(active.batchItems ?? [active.item])) {
        if (active.item.autoResume) {
          this.commitAutoResumeDispatch(sessionId, active.item, 'unconfirmed');
          this.notifyUnconfirmedAutoResumeTurn(sessionId, active.item);
        }
        active.outcomeUnknown = true;
        state.activeTurn = null;
        state.stickyError = null;
        state.error = message ?? state.error;
        setErrorProjectionSignals(state, signals);
        this.holdUnknownOutcome(state, active.item, active);
        this.emit(sessionId);
        return;
      }
      if (activePastDispatchHooks || directItem || pendingSteerWorkerItem) {
        const item = pendingSteerWorkerItem ?? active?.item ?? directItem ?? null;
        const steerPersistenceError = active?.workerSteerPersistenceError;
        if (pendingSteerWorkerItem && steerPersistenceError && state.stickyError === steerPersistenceError) {
          state.detachedSteerPersistenceError = {
            message: steerPersistenceError,
            recoveryClientId: pendingSteerWorkerItem.clientId,
          };
        }
        state.activeTurn = null;
        state.stickyError = null;
        const schedulerItem = item && isSchedulerManagedInput(item);
        const resumableCandidate = this.isResumableTurnErrorCandidate(sessionId, message, signals, item);
        const scheduledQuota = isScheduledQuotaRecovery(item, message, signals);
        const scheduledNetwork = isScheduledNetworkRecovery(item, message, signals);
        const scheduledRestart = isScheduledRestartRecovery(item, signals);
        setErrorProjectionSignals(state, signals);
        const outcome = this.setActiveTurnRecovery(state, item, {
          allowSchedulerAutoResume:
            Boolean(schedulerItem && resumableCandidate) ||
            scheduledQuota ||
            scheduledNetwork ||
            scheduledRestart,
          persistedFailure: true,
          failure: { ...signals, message },
        });
        if (active && (activePastDispatchHooks || pendingSteerWorkerItem) &&
          state.recovery?.kind === 'active-turn' && meta?.sessionInstanceId &&
          meta.sessionTurnGeneration !== undefined && active.vendorTurnGeneration === meta.sessionTurnGeneration) {
          this.terminalRecoveryOwners.set(state.recovery, {
            instanceId: meta.sessionInstanceId, generation: meta.sessionTurnGeneration,
          });
        }
        this.recordAcpTransientFailure(sessionId, item, { ...signals, message }, state.recovery);
        if (state.recovery && isSafetyRefusalTurnFailure(message, signals)) {
          this.safetyRefusalRecoveries.add(state.recovery);
        }
        if (outcome === 'dropped-scheduler') {
          state.error = message ?? state.error;
          this.markPendingExternalTerminalDone(sessionId, state);
          this.emit(sessionId);
          this.scheduleDrainAfterExternalTurnSettles(sessionId, 'scheduler-prompt-terminal-error');
          return;
        }
        if (!stoppedByUser && outcome === 'kept' && item && this.tryWaitForEndedRemoteRun(sessionId, state, item, message, signals)) return;
        if (!stoppedByUser && outcome === 'kept' && item && this.tryHoldTurnForSleep(sessionId, state, item, message, signals)) return;
        const previousError = state.error;
        const preferProviderGroup =
          !stoppedByUser && outcome === 'kept' && item
            ? this.isProviderGroupPreferredError(sessionId, item, message, signals)
            : false;
        let takeover =
          !stoppedByUser && outcome === 'kept' && item && !preferProviderGroup
            ? this.notifyResumableTurnError(sessionId, item, message, signals, false)
            : null;
        if (!takeover && !stoppedByUser && outcome === 'kept' && item) {
          state.error = message ?? state.error;
          this.holdForProviderGroupSwitch(sessionId, state, item, message, signals);
          if (preferProviderGroup && !state.providerGroupSwitchHold) {
            takeover = this.notifyResumableTurnError(sessionId, item, message, signals, false);
          }
        }
        if (takeover) {
          state.autoResumePending = takeover;
          state.autoResumeAttemptToken = takeover.sessionTotal;
          state.error = null;
          clearErrorProjectionSignals(state);
        } else {
          state.error = message ?? previousError;
          if (
            schedulerItem &&
            !scheduledQuota &&
            !scheduledNetwork &&
            !(scheduledRestart && state.providerGroupSwitchHold)
          ) {
            this.setActiveTurnRecovery(state, item, { persistedFailure: true });
            this.markPendingExternalTerminalDone(sessionId, state);
            this.emit(sessionId);
            this.scheduleDrainAfterExternalTurnSettles(
              sessionId,
              'scheduler-prompt-terminal-error',
            );
            return;
          }
        }
        this.emit(sessionId);
        if (!takeover && !stoppedByUser && outcome === 'kept' && item) {
          this.notifyUsageLimitedTurnError(sessionId, item, message, signals);
        }
        return;
      }
      if (active?.persisting) {
        const resumableCandidate = this.isResumableTurnErrorCandidate(sessionId, message, signals, active.item);
        const sleepHeld = active.item && this.deps.shouldHoldTurnForSleep?.(sessionId, active.item, { ...signals, message });
        recordPendingTerminalEvent(active, {
          type: 'error',
          message,
          signals,
          ...(resumableCandidate ? { resumableCandidate: true } : {}),
          ...(sleepHeld ? { sleepHeld: true } : {}),
        });
        const stickyError = state.stickyError;
        state.error = resumableCandidate
          ? (stickyError ?? state.error)
          : (stickyError ?? message ?? state.error);
        if (!resumableCandidate) {
          if (stickyError !== null) clearErrorProjectionSignals(state);
          else setErrorProjectionSignals(state, signals);
        }
        state.recovery = null;
        this.emit(sessionId);
        return;
      }
      if (activeDispatched) {
        state.activeTurn = null;
        const stickyError = state.stickyError;
        state.error = stickyError ?? message ?? state.error;
        state.stickyError = state.error;
        if (stickyError !== null) clearErrorProjectionSignals(state);
        else setErrorProjectionSignals(state, signals);
        state.recovery = null;
        this.emit(sessionId);
        this.scheduleDrain(sessionId, 'terminal-error-after-unpersisted-dispatch');
        return;
      }
      state.error = message ?? state.error;
      setErrorProjectionSignals(state, signals);
      state.errorCanContinue = directCanContinue;
      this.markPendingExternalTerminalDone(sessionId, state);
      this.emit(sessionId);
      this.scheduleDrainAfterExternalTurnSettles(sessionId, 'terminal-error-without-active-turn');
      return;
    }
    if (state.pendingExternalTerminalDone) {
      this.clearPendingExternalTerminalDone(state);
      this.emit(sessionId);
      this.scheduleDrain(sessionId, 'terminal-error-paired-done');
      return;
    }
    if (active?.persisting) {
      const deferredError = this.boundObservedTerminalError(sessionId, active);
      recordPendingTerminalEvent(
        active,
        deferredError
          ? {
              type: 'error',
              message: deferredError.message,
              signals: deferredError.signals,
            }
          : { type: 'done' },
      );
      this.emit(sessionId);
      return;
    }
    if (
      active &&
      !isActiveTurnDispatched(active) &&
      (!active.persisted || active.dispatchLifecycle === 'awaiting-dispatch-hooks')
    ) {
      log.warn('stray turn-done ignored for pre-dispatch active turn', {
        sessionId,
        clientId: active.item?.clientId,
        controlKind: active.controlKind,
        dispatchLifecycle: active.dispatchLifecycle,
        persisted: active.persisted,
      });
      this.emit(sessionId);
      return;
    }
    if (active && isActiveTurnDispatched(active)) {
      const observed = this.readObservedCurrentTurnTerminal(sessionId);
      if (observed?.kind === 'error') {
        if (this.observedMatchesBoundActiveTurn(active, observed)) {
          if (!this.consumeSuppressedObservedError(sessionId, observed)) {
            const signals: Omit<InterruptedTurnErrorSignals, 'message'> = {
              ...(observed.reason ? { reason: observed.reason } : {}),
              ...(observed.sdkError ? { sdkError: redactSensitiveText(observed.sdkError) } : {}),
              ...(typeof observed.errorStatus === 'number'
                ? { errorStatus: observed.errorStatus }
                : {}),
              ...(observed.toolLoop ? { toolLoop: observed.toolLoop } : {}),
              ...(observed.outputLimit ? { outputLimit: observed.outputLimit } : {}),
              ...(observed.actionRequired ? { actionRequired: observed.actionRequired } : {}),
            };
            this.onTurnEvent(
              sessionId,
              'error',
              redactSensitiveText(observed.message ?? 'Turn ended with an error'),
              Object.keys(signals).length > 0 ? signals : undefined,
              meta,
            );
            return;
          }
        } else {
          log.warn('ignored turn-done while leftover activeTurn does not match observed error', {
            sessionId,
            clientId: active.item?.clientId,
            boundGeneration: active.vendorTurnGeneration ?? null,
            observedGeneration: observed.generation ?? null,
          });
          this.emit(sessionId);
          return;
        }
      }
    }
    state.activeTurn = null;
    if (state.recovery?.kind === 'queue-head') {
      this.emit(sessionId);
      return;
    }
    if (!active && state.recovery?.kind === 'active-turn') {
      this.emit(sessionId);
      return;
    }
    if (state.stickyError) {
      state.error = state.stickyError;
      state.recovery = null;
      this.emit(sessionId);
      this.scheduleDrain(sessionId, 'turn-done-after-sticky-error');
      return;
    }
    state.error = null;
    clearErrorProjectionSignals(state);
    state.recovery = null;
    const sessionIdentity = this.deps.getTurnSessionIdentity?.(sessionId);
    if (active?.persisted && active.item && !active.controlKind && sessionIdentity &&
        !active.item.sharedTaskAuthor && !isSchedulerOriginItem(active.item)) {
      state.providerContinuationCandidate = { turn: active, sessionIdentity };
    }
    if (active && !active.stopped && !state.lastStopPauseQueue && this.canAutoReleaseRestorePausedQueue(state)) {
      this.emit(sessionId);
      void this.releaseRestoredQueue(sessionId, state, 'turn-done');
      return;
    }
    this.emit(sessionId);
    this.scheduleDrain(sessionId, 'turn-done');
  }

  onSessionClosed(
    sessionId: string,
    opts?: {
      preserveInputBoundary?: boolean;
      preserveAutoResumeIntent?: boolean;
      wakeQueuedInput?: boolean;
    },
  ): void {
    this.lastDrainBlockedInfo.delete(sessionId);
    const state = this.getState(sessionId);
    if (!opts?.preserveInputBoundary && !opts?.preserveAutoResumeIntent && !opts?.wakeQueuedInput) {
      this.releaseRemoteAutoBridgeWait(sessionId);
    }
    state.providerContinuationCandidate = undefined;
    state.suppressedTerminalError = null;
    if (!opts?.preserveAutoResumeIntent) {
      const startupAdmissionInput = this.pendingStartupAdmissionInput(state);
      this.supersedePendingAutoResumeRecoveries(sessionId);
      this.cancelRemoteStartupLease(state, { clearProjection: true });
      if (isStartupTakeoverReason(state.autoResumePending?.reason)) state.autoResumePending = null;
      if (startupAdmissionInput) this.notifyRejectedUserTurn(sessionId, startupAdmissionInput);
      state.usageLimitWait = null;
      state.networkRecoveryWait = null;
      if (startupAdmissionInput) this.notifyUndispatchedInputFailure(sessionId, startupAdmissionInput, state, 'queue-head');
    }
    const releasedAbortLock = state.queueAbortPending;
    this.cancelScheduledDrain(state);
    const idleHead = this.idleHeads.get(state);
    if (!opts?.wakeQueuedInput && idleHead?.timer) {
      clearTimeout(idleHead.timer);
      delete idleHead.timer;
    }
    this.clearAbortReconcileRetry(state);
    this.clearSessionRunningRetry(state);
    this.clearPendingExternalTerminalDone(state);
    if (!opts?.preserveInputBoundary) this.abortInputBoundary(sessionId);
    this.abortSteerTransactions(sessionId);
    this.materializeInFlightPeerSteers(state, 'keep');
    const active = state.activeTurn;
    const preserveUndispatchedAutoResume =
      opts?.preserveAutoResumeIntent === true &&
      Boolean(active && !isActiveTurnDispatched(active) && active.item?.autoResume);
    if (preserveUndispatchedAutoResume && active?.sendStarted) {
      this.recordActiveTurnClosedBeforeSendOutcome(state, active, opts?.preserveInputBoundary === true);
      state.queueAbortPending = false;
      state.abortBoundaryToken = null;
      this.clearAllSteeringMarkers(state);
      this.emit(sessionId);
      return;
    }
    if (preserveUndispatchedAutoResume && active) {
      this.requeuePreservedUndispatchedAutoResume(sessionId, state, active);
    } else if (active && !isActiveTurnDispatched(active)) {
      if (active.sendStarted) {
        this.recordActiveTurnClosedBeforeSendOutcome(state, active, opts?.preserveInputBoundary === true);
      } else if (
        opts?.preserveInputBoundary === true &&
        active.vendorTurnGeneration === null &&
        !active.persisted &&
        !active.persisting
      ) {
      } else {
        this.handleActiveTurnClosedBeforeDispatch(sessionId, state, active);
      }
      state.queueAbortPending = false;
      state.abortBoundaryToken = null;
      this.clearAllSteeringMarkers(state);
      this.emit(sessionId);
      return;
    }
    if (opts?.preserveAutoResumeIntent && !preserveUndispatchedAutoResume) {
      for (const item of state.pendingQueue.filter((queued) => queued.autoResume)) {
        this.abandonAutoResumeAfterTransientFailure(sessionId, state, item, 'unexpected-close');
      }
    }
    state.activeTurn = null;
    state.queueAbortPending = false;
    state.abortBoundaryToken = null;
    this.clearAllSteeringMarkers(state);
    this.emit(sessionId);
    if (releasedAbortLock) this.scheduleDrain(sessionId, 'session-closed-abort-boundary');
    else if (opts?.preserveAutoResumeIntent && this.hasQueuedAutoResume(sessionId)) {
      this.scheduleDrain(sessionId, 'session-closed-preserved-auto-resume');
    } else if (opts?.wakeQueuedInput && state.pendingQueue.length > 0) {
      this.scheduleDrain(sessionId, 'session-closed-unexpected');
    } else {
      this.noteClosedSessionForEviction(sessionId, state);
    }
  }

  private canEvictClosedSessionState(sessionId: string, state: SessionInputState): boolean {
    return (
      !this.queueRestorePromises.has(sessionId) &&
      !this.pendingAutoResumeRecoveries.has(sessionId) &&
      !this.sharedReconnectClaims.has(sessionId) &&
      !this.steerAbortControllers.has(sessionId) &&
      !this.steerRequestLineages.has(sessionId) &&
      !this.inputBoundaryAbortControllers.has(sessionId) &&
      state.pendingQueue.length === 0 &&
      state.unsentInputs.size === 0 &&
      state.pendingCompacts.length === 0 &&
      state.directSteeringItems.length === 0 &&
      state.acceptedSteersByUuid.size === 0 &&
      state.isolatedUncertainPeerClientIds.size === 0 &&
      state.pendingEdits.size === 0 &&
      state.queueEditLocks.size === 0 &&
      state.queueInteractionLocks.length === 0 &&
      state.interactionLocksPreservedOnStop.length === 0 &&
      state.activeTurn === null &&
      state.recovery === null &&
      state.error === null &&
      state.stickyError === null &&
      state.detachedSteerPersistenceError === null &&
      state.toolLoop === null &&
      state.outputLimit === null &&
      state.autoResumePending === null &&
      state.autoResumeAttemptToken === null &&
      state.usageLimitWait === null &&
      state.networkRecoveryWait === null &&
      state.providerGroupSwitchHold === null &&
      state.remoteStartupLease === null &&
      state.credentialSwitchWait === null &&
      !state.queuePaused &&
      !state.queuePausedByRestore &&
      !state.executionPausedByOwner &&
      state.executionPauseWriteHolders === 0 &&
      state.orcaReportsStopped !== true &&
      state.uncertainDeliveryClientId === null &&
      !state.drainScheduled &&
      !state.pendingExternalTerminalDone &&
      !state.queueAbortPending &&
      state.abortBoundaryToken === null &&
      state.abortReconcileRetryTimer === null &&
      state.sessionRunningRetryTimer === null &&
      state.credentialSwitchRetryTimer === null &&
      state.pendingExternalTerminalDoneTimer === null
    );
  }

  private noteClosedSessionForEviction(sessionId: string, state: SessionInputState): void {
    state.retractedSteerUuids.clear();
    if (!this.canEvictClosedSessionState(sessionId, state)) {
      this.closedSessionLru.delete(sessionId);
      return;
    }
    this.closedSessionLru.delete(sessionId);
    this.closedSessionLru.add(sessionId);
    while (this.closedSessionLru.size > AgentInputCoordinator.MAX_CLOSED_SESSION_STATES) {
      const candidateId = this.closedSessionLru.values().next().value;
      if (candidateId === undefined) break;
      this.closedSessionLru.delete(candidateId);
      const candidateState = this.states.get(candidateId);
      if (!candidateState || !this.canEvictClosedSessionState(candidateId, candidateState)) continue;
      this.rememberEvictedBoundary(candidateId, candidateState);
      this.states.delete(candidateId);
      this.restoredQueueSessions.delete(candidateId);
      this.restoreAttempted.delete(candidateId);
      this.lastQueueSnapshotJson.delete(candidateId);
      this.lastDrainBlockedInfo.delete(candidateId);
    }
  }

  private projectQueueInspection(state: SessionInputState): SessionQueueInspectionEntry[] {
    const activeItem =
      state.activeTurn?.item && !isActiveTurnDispatched(state.activeTurn)
        ? state.activeTurn.item
        : null;
    return projectSessionQueueForInspection(
      state.pendingQueue,
      state.steeringQueueClientIds,
      activeItem,
      [...(activeItem ? state.activeTurn?.batchItems?.slice(1) ?? [] : []), ...state.directSteeringItems],
    );
  }

  private isCurrentSteerRequest(
    state: SessionInputState,
    clientId: string,
    generation: number,
    token: symbol,
  ): boolean {
    return state.generation === generation && state.steeringRequestTokens.get(clientId) === token;
  }

  private clearSteeringMarker(
    state: SessionInputState,
    clientId: string,
    expected?: { generation: number; token: symbol },
  ): boolean {
    if (
      expected &&
      !this.isCurrentSteerRequest(state, clientId, expected.generation, expected.token)
    ) {
      return false;
    }
    const existed = state.steeringQueueClientIds.includes(clientId);
    state.steeringQueueClientIds = state.steeringQueueClientIds.filter((id) => id !== clientId);
    state.steeringRequestTokens.delete(clientId);
    state.inFlightPeerSteerCorrelations.delete(clientId);
    this.clearDirectSteeringItem(state, clientId);
    return existed;
  }

  private clearDirectSteeringItem(state: SessionInputState, clientId: string): void {
    state.directSteeringItems = state.directSteeringItems.filter(
      (item) => item.clientId !== clientId,
    );
  }

  private clearAllSteeringMarkers(state: SessionInputState): void {
    state.steeringQueueClientIds = [];
    state.steeringRequestTokens.clear();
    state.inFlightPeerSteerCorrelations.clear();
    state.directSteeringItems = [];
    state.steerBlockedDrainContext = null;
  }

  private rememberEvictedBoundary(sessionId: string, state: InputBoundary): void {
    const { generation, clearBoundaryMs, fencedStaleTerminal } = state;
    if (generation === 0 && !fencedStaleTerminal) return;
    const boundary = { generation, clearBoundaryMs, fencedStaleTerminal };
    if (this.pendingClears.has(sessionId)) {
      this.pendingClears.set(sessionId, boundary);
      return;
    }
    this.evictedBoundaries.set(sessionId, boundary);
    if (this.evictedBoundaries.size > AgentInputCoordinator.MAX_CLOSED_SESSION_STATES) {
      const oldest = this.evictedBoundaries.keys().next().value;
      if (oldest !== undefined) this.evictedBoundaries.delete(oldest);
    }
  }

  private inputBoundary(sessionId: string): InputBoundary | undefined {
    return this.states.get(sessionId) ?? this.pendingClears.get(sessionId) ?? this.evictedBoundaries.get(sessionId);
  }

  private initialStateFor(sessionId: string): SessionInputState {
    const boundary = this.inputBoundary(sessionId);
    return createInitialInputState(boundary?.generation, boundary?.clearBoundaryMs, boundary?.fencedStaleTerminal);
  }

  private getState(sessionId: string): SessionInputState {
    this.closedSessionLru.delete(sessionId);
    let state = this.states.get(sessionId);
    if (!state) {
      state = this.initialStateFor(sessionId);
      this.evictedBoundaries.delete(sessionId);
      this.states.set(sessionId, state);
    }
    return state;
  }

  private emit(sessionId: string): void {
    const state = this.states.get(sessionId);
    if (state && (state.pendingQueue.length || this.idleHeads.has(state))) this.observeIdleHead(sessionId, state);
    if (this.remoteAutoBridgeWaits.has(sessionId)
      && !state?.pendingQueue.some(item => item.held !== true && item.origin?.kind === 'orca' && item.origin.autoBridge === true)) {
      this.releaseRemoteAutoBridgeWait(sessionId);
    }
    if (state?.pendingEdits.size) {
      for (const id of state.pendingEdits.keys()) {
        if (!state.pendingQueue.some(item => item.clientId === id)) state.pendingEdits.delete(id);
      }
    }
    this.emitProjection(sessionId);
    this.maybePersistQueueSnapshot(sessionId);
  }

  private computeQueueSnapshotItems(sessionId: string, state: SessionInputState): AgentInputQueueSnapshotItem[] {
    const active = state.activeTurn;
    const activeItem = (active?.batchItems ?? (active?.item ? [active.item] : [])).filter(item =>
      (this.orcaBatchDispatch.has(item) || (!active?.persisted && !active?.batchPersistedClientIds?.has(item.clientId))) &&
      !state.pendingQueue.some(q => q.clientId === item.clientId));
    const queued = [...activeItem, ...state.pendingQueue];
    const steeringReports = state.directSteeringItems.filter(item =>
      ((requiresOrcaReportPersistence(item) && item.durableDelivery) || isOrcaPeerDeliveryItem(item))
      && !queued.some(queuedItem => queuedItem.clientId === item.clientId));
    const snapshotItem = (item: AgentInputQueuedMessage): SnapshotQueueItem => {
      const { unsentGeneration: _generation, ownedAttachmentReceipts: _receipts,
        startupDispatchPending: _startupDispatch,
        pendingEdit: _untrustedEdit, dispatchRefusal: _refusal, acceptedReplay: _untrustedReplay, codexAccountReadRetry: _untrustedCodexRetry, orcaBatchDispatch: _untrustedBatch, localTaskActionAuth: _untrustedAuth, ...sanitized } = sanitizeQueuedMessageForPersistence(item) as SnapshotQueueItem;
      const receipts = item.files?.length || item.chatMessage.images?.length || item.chatMessage.files?.length
        ? this.deps.getQueueAttachmentReceipts?.(sessionId, item.clientId)
        : undefined;
      return receipts?.length ? { ...sanitized, ownedAttachmentReceipts: receipts } : sanitized;
    };
    return [...queued, ...steeringReports]
      .filter((item) => !isSchedulerManagedInput(item) && !isRemoteExecBackgroundWakeupClientId(item.clientId))
      .map((item) => {
        const sanitized = snapshotItem(item);
        if (state.startupDispatch?.clientId === item.clientId) sanitized.startupDispatchPending = true;
        const edit = state.pendingEdits.get(item.clientId)?.snapshot;
        if (edit) sanitized.pendingEdit = edit;
        const batchDispatch = this.orcaBatchDispatch.get(item);
        if (batchDispatch) sanitized.orcaBatchDispatch = batchDispatch;
        if (sanitized.orcaReportDelivery && state.steeringQueueClientIds.includes(item.clientId)) {
          sanitized.orcaReportDelivery = { ...sanitized.orcaReportDelivery, steerUnconfirmed: true };
        }
        if (isOrcaPeerDeliveryItem(item) && state.steeringQueueClientIds.includes(item.clientId)) {
          const correlation = state.inFlightPeerSteerCorrelations.get(item.clientId);
          sanitized.orcaPeerDelivery = {
            ...sanitized.orcaPeerDelivery,
            peerRole: 'peer',
            steerState: 'uncertain',
            ...(correlation?.messageUuid ? { steerMessageUuid: correlation.messageUuid } : {}),
            ...(correlation?.sessionInstanceId
              ? { steerSessionInstanceId: correlation.sessionInstanceId }
              : {}),
            ...(typeof correlation?.turnGeneration === 'number'
              ? { steerTurnGeneration: correlation.turnGeneration }
              : {}),
          };
        }
        const localTaskActionAuth = readPersistedLocalTaskActionAuth(sessionId, item);
        if (localTaskActionAuth) sanitized.localTaskActionAuth = localTaskActionAuth;
        const acceptedReplay = this.acceptedHistoryReplays.has(item) ? { acceptedReplay: true as const } : {};
        const codexAccountReadRetry = this.hasCodexAccountReadRetry(item) ? { codexAccountReadRetry: true as const } : {};
        return this.queuedRemoteCompatRefusals.has(item)
          ? { ...sanitized, ...acceptedReplay, ...codexAccountReadRetry, dispatchRefusal: REMOTE_COMPAT_QUEUE_REFUSAL }
          : { ...sanitized, ...acceptedReplay, ...codexAccountReadRetry };
      }).concat([...state.unsentInputs.values()].map(({ item, generation }) => ({
        ...snapshotItem(item),
        unsentGeneration: generation,
        ...(this.hasCodexAccountReadRetry(item) ? { codexAccountReadRetry: true as const } : {}),
      })));
  }

  private maybePersistQueueSnapshot(sessionId: string, verifyEditCommit?: () => Promise<boolean>): void | Promise<void> {
    if (!this.deps.persistQueueSnapshot) return;
    if (!this.restoredQueueSessions.has(sessionId)) return;
    const state = this.states.get(sessionId);
    if (!state) return;
    const attempt = state.startupDispatch;
    if (attempt && ((attempt.phase === 'released' ? state.queuePaused : !state.queuePausedByRestore)
      || (state.activeTurn?.item?.clientId !== attempt.clientId && !this.drainRowAtFront(sessionId, state, attempt.clientId)))) {
      delete state.startupDispatch;
    }
    const items = this.computeQueueSnapshotItems(sessionId, state);
    const orcaReportsStopped = state.orcaReportsStopped === true;
    const heldAccountRetry = (item: AgentInputQueuedMessage) => this.hasCodexAccountReadRetry(item)
      && items.some(saved => saved.clientId === item.clientId);
    const activeItems = state.activeTurn?.batchItems ?? (state.activeTurn?.item ? [state.activeTurn.item] : []);
    const accountRetryPausedOnRestore = activeItems.some(heldAccountRetry)
      || state.pendingQueue.some(heldAccountRetry);
    const queuePausedByUser = items.length > 0
      && ((state.queuePaused && !state.queuePausedByRestore) || accountRetryPausedOnRestore);
    const json = JSON.stringify([items, orcaReportsStopped, queuePausedByUser]);
    if (this.lastQueueSnapshotJson.get(sessionId) === json) return;
    this.lastQueueSnapshotJson.set(sessionId, json);
    const result = verifyEditCommit
      ? this.deps.persistQueueSnapshot(sessionId, items, orcaReportsStopped, queuePausedByUser, verifyEditCommit)
      : queuePausedByUser
      ? this.deps.persistQueueSnapshot(sessionId, items, orcaReportsStopped, true)
      : orcaReportsStopped
        ? this.deps.persistQueueSnapshot(sessionId, items, true)
        : this.deps.persistQueueSnapshot(sessionId, items);
    if (result && typeof (result as Promise<void>).then === 'function') {
      const tracked = (result as Promise<void>).then(
        () => undefined,
        (err) => {
          if (this.lastQueueSnapshotJson.get(sessionId) === json) {
            this.lastQueueSnapshotJson.delete(sessionId);
          }
          throw err;
        },
      );
      tracked.catch(() => undefined);
      this.latestSnapshotPersistPromises.set(sessionId, tracked);
    }
    return result;
  }

  async awaitLatestSnapshotPersistence(sessionId: string): Promise<void> {
    const tracked = this.latestSnapshotPersistPromises.get(sessionId);
    if (tracked) {
      await tracked;
    }
    if (this.deps.awaitQueuePersistence) {
      await this.deps.awaitQueuePersistence(sessionId);
    }
  }

  private toProjection(sessionId: string, state: SessionInputState): AgentInputProjection {
    const dispatchHead = this.drainQueueHead(sessionId, state);
    const lease = state.remoteStartupLease;
    const waitingForDevice = state.recovery?.kind === 'queue-head' && (
      typeof this.queueHeadWaits.get(state.recovery) === 'string' ||
      (lease && state.autoResumePending === lease.info && state.recovery.clientId === lease.clientId
        && dispatchHead?.clientId === lease.clientId)
    ) ? state.recovery.clientId : null;
    const pendingQueue = state.pendingQueue.map((item) => {
      const projected = this.toProjectedItem(item);
      if (this.orcaBatchDispatch.has(item)) projected.pendingBatchDispatch = true;
      if (waitingForDevice === item.clientId) projected.waitingForRemoteAccount = true;
      return projected;
    });
    const groupSwitchHeld = isProviderGroupSwitchHoldLive(state);
    const head = dispatchHead ?? this.queueDispatchHead(state) ?? state.pendingQueue[0];
    const restoredRefusal = state.queuePausedByRestore && !state.recovery && head && this.queuedRemoteCompatRefusals.has(head)
      ? `[${REMOTE_COMPAT_QUEUE_REFUSAL}]` : null;
    const turnError = groupSwitchHeld || (state.autoResumePending?.reason === 'orca-report-preparation'
      || isStartupTakeoverReason(state.autoResumePending?.reason))
      ? null : state.error ?? restoredRefusal;
    const autoResumePending = state.autoResumePending ?? (
      groupSwitchHeld
        ? state.providerGroupSwitchHold!.info
        : state.activeTurn && state.activeTurn.dispatchLifecycle !== 'dispatched'
          ? state.activeTurn.providerGroupReconnect ??
            (state.remoteStartupLease && state.activeTurn.item?.clientId === state.remoteStartupLease.clientId
              ? state.remoteStartupLease.info
              : undefined) ??
            (state.activeTurn.item?.autoResume ? state.activeTurn.item.autoResumeInfo : undefined)
          : undefined
    );
    const error = turnError ?? (
      !groupSwitchHeld && state.autoResumeAttemptToken === null && !state.recovery
        ? state.detachedSteerPersistenceError?.message ?? null : null
    );
    const reconnectHandoff = turnError && state.errorReason === 'codex_reconnect_stalled' && state.recovery
      ? this.reconnectRecoveries.get(state.recovery) : undefined;
    const recovery: AgentInputRecovery =
      state.recovery?.kind === 'active-turn'
        ? { ...state.recovery, item: this.toProjectedItem(state.recovery.item) }
        : state.recovery;
    const pendingSteers = this.steerRequestLineages.get(sessionId);
    const turnInProgress = this.isDispatchBoundaryBusy(sessionId, state);
    const retryQueueHead = state.recovery?.kind === 'queue-head'
      ? this.drainRowAtFront(sessionId, state, state.recovery.clientId)
      : undefined;
    const errorRetryText = this.hasUnknownOutcome(state) ? null : retryQueueHead
      ? projectionRetryText([retryQueueHead], state.recovery)
      : projectionRetryText(state.pendingQueue, state.recovery);
    const tailRecovery = this.toTailRecovery(state, error, turnError, turnInProgress, errorRetryText);
    return {
      sessionId,
      pendingQueue,
      ...(state.unsentInputs.size ? {
        unsentInputs: [...state.unsentInputs.values()].map(({ item, generation, byokBindingRemoved }) => ({
          item: this.toProjectedItem(item), generation, receivedAt: item.hostAcceptedAtMs,
          ...(byokBindingRemoved && (!state.queuedRoute
            || (state.queuedRoute.model === item.createOpts.model
              && (state.queuedRoute.providerId ?? null) === (item.createOpts.providerId ?? null)))
            ? { retryBlockedByByokBinding: true as const } : {}),
        })),
      } : {}),
      turnInProgress,
      ...(state.pendingCompacts.length ? { compactQueued: true as const } : {}),
      queueSnapshot: {
        host: this.projectionHost,
        sequence: ++this.projectionSequence,
        ...(pendingSteers?.size ? { pendingSteerClientIds: [...pendingSteers.keys()] } : {}),
        ...(this.isQueueRestored(sessionId)
          ? {
              dispatchClientId: state.activeTurn?.item?.clientId ?? null,
              ...(state.activeTurn?.item ? { dispatchDelivery: state.activeTurn.delivery } : {}),
            }
          : {}),
      },
      ...(state.withdrawnQueueClientIds.length ? { withdrawnQueueClientIds: [...state.withdrawnQueueClientIds] } : {}),
      clearBoundaryMs: state.clearBoundaryMs,
      continuationInFlightClientId:
        state.activeTurn?.item && isUiContinuationItem(state.activeTurn.item)
          ? state.activeTurn.item.clientId
          : null,
      continuationTurnClientId: state.activeTurn?.continuationOwnerClientId ?? null,
      ...(this.deps.supportsSameTurnSteer?.(sessionId) === false ? { steerUnsupported: true } : {}),
      steeringQueueClientIds: [...state.steeringQueueClientIds],
      queuePaused: state.queuePaused,
      ...(state.pendingQueue.length > 0 ? { queueHoldPerMessage: true as const } : {}),
      queueExpanded: state.queueExpanded,
      queueInteractionLocks: [...state.queueInteractionLocks],
      queueEditLocks: [...new Set([...state.queueEditLocks.keys(), ...state.pendingEdits.keys()])],
      queueAbortPending: state.queueAbortPending,
      error,
      ...(turnError && state.errorInstanceId ? { errorInstanceId: state.errorInstanceId } : {}),
      ...(turnError && state.errorPersistBinding?.message === turnError
        ? { errorPersistId: state.errorPersistBinding.persistId }
        : {}),
      ...(turnError && state.errorCanContinue ? { errorCanContinue: true } : {}),
      ...(tailRecovery ? { tailRecovery } : {}),
      ...(reconnectHandoff && reconnectHandoff !== 'accepted' ? { reconnectHandoff } : {}),
      ...(turnError && state.errorReason ? { errorReason: state.errorReason } : {}),
      ...(turnError && state.toolLoop ? { toolLoop: state.toolLoop } : {}),
      ...(turnError && state.errorReason === ACP_ACTION_REQUIRED_REASON && state.actionRequired ? { actionRequired: state.actionRequired } : {}),
      ...(turnError && state.outputLimit ? { outputLimit: state.outputLimit } : {}),
      recovery,
      ...(autoResumePending ? { autoResumePending } : {}),
      usageLimitWait: !groupSwitchHeld && isUsageLimitWaitLive(state)
        ? { resumeAt: state.usageLimitWait!.resumeAt! }
        : null,
      networkRecoveryWait: !groupSwitchHeld && isNetworkRecoveryWaitLive(state)
        ? {
            expiresAt: state.networkRecoveryWait!.expiresAt!,
            reason: state.networkRecoveryWait!.reason!,
          }
        : null,
      errorRetryText,
      credentialSwitchWait: state.credentialSwitchWait
        ? {
            clientId: state.credentialSwitchWait.clientId,
            blockedBySessionIds: [...state.credentialSwitchWait.blockedBySessionIds],
          }
        : null,
    };
  }

  private isTailRecoveryCurrent(sessionId: string, id: string, retry = false): boolean {
    const projection = this.getProjection(sessionId);
    return projection.tailRecovery?.id === id && (!retry || projection.errorRetryText !== null);
  }

  private toTailRecovery(
    state: SessionInputState,
    error: string | null,
    turnError: string | null,
    turnInProgress: boolean,
    errorRetryText: string | null,
  ): AgentInputTailRecovery | undefined {
    if (!error) {
      this.tailRecoveryIds.delete(state);
      return undefined;
    }
    const recovery = turnError ? state.recovery : null;
    const epoch = this.tailFailureEpochs.get(state) ?? 0;
    const queueHead = recovery?.kind === 'queue-head' ? recovery : null;
    const detached = turnError ? null : state.detachedSteerPersistenceError;
    const known = this.tailRecoveryIds.get(state);
    const id = known && known.epoch === epoch && known.queueHead === queueHead && known.detached === detached
      && known.error === error ? known.id : crypto.randomUUID();
    if (id !== known?.id) this.tailRecoveryIds.set(state, { epoch, queueHead, detached, error, id });
    if (!turnError || this.hasUnknownOutcome(state) || state.errorReason === ACP_POLICY_REFUSAL_REASON) return { id, action: 'dismiss' };
    const requiresChange = state.errorReason !== ACP_ACTION_REQUIRED_REASON && requiresTailRecoveryChange(turnError);
    if (recovery && errorRetryText !== null) {
      return requiresChange
        ? { id, action: 'dismiss' }
        : { id, action: 'retry', targetClientId: recovery.kind === 'active-turn' ? recovery.item.clientId : recovery.clientId };
    }
    if (requiresChange) return { id, action: 'dismiss' };
    const canContinue = canContinueFailedTurn({
      error: turnError,
      retryText: null,
      running: turnInProgress || state.queueAbortPending || state.credentialSwitchWait !== null || state.pendingQueue.length > 0,
      hostCanContinue: state.errorCanContinue,
    });
    return { id, action: canContinue ? 'continue' : 'dismiss' };
  }

  private toProjectedItem(item: AgentInputQueuedMessage): AgentInputQueuedMessage {
    const projected = { ...item };
    delete (projected as SnapshotQueueItem).dispatchRefusal;
    delete (projected as SnapshotQueueItem).unsentGeneration;
    delete (projected as SnapshotQueueItem).ownedAttachmentReceipts;
    delete (projected as SnapshotQueueItem).acceptedReplay;
    delete (projected as SnapshotQueueItem).codexAccountReadRetry;
    delete (projected as SnapshotQueueItem).pendingEdit;
    delete (projected as SnapshotQueueItem).orcaBatchDispatch;
    delete (projected as SnapshotQueueItem).localTaskActionAuth;
    Reflect.deleteProperty(projected, MCP_APP_MESSAGE_GUARD);
    Reflect.deleteProperty(projected, TASK_ACTION_INPUT_GUARD);
    Reflect.deleteProperty(projected, LOCAL_TASK_ACTION_INPUT_AUTH);
    Reflect.deleteProperty(projected, TELEGRAM_QUESTION_ORIGIN);
    Reflect.deleteProperty(projected, HOST_WAKE_ROUTE);
    delete projected[HOST_ONLY_AGENT_PREFIX];
    delete projected.hostAcceptedAtMs;
    delete projected.pendingBatchDispatch;
    delete projected.waitingForRemoteAccount;
    delete projected.orcaReportDelivery;
    delete projected.orcaReportDeliveryFence;
    delete projected.mergedDeliveryClientIds;
    delete projected.autoReviewUserText;
    delete projected.feishuCardReply;
    delete projected.directSessionRecovery;
    delete projected.botTaskCoordination;
    delete projected.silent;
    delete projected.quietArchiveOnSilentComplete;
    delete projected.contextFiles;
    delete projected.fromDeviceLinkClient;
    delete projected.localRendererInput;
    delete projected.agentOmitsTriggerPrefix;
    delete projected.trustedSessionReferenceContexts;
    delete projected.sessionReferencesRequireTrustedSnapshot;
    delete (projected as Record<string, unknown>)[TRUSTED_DESKTOP_PI_COMMAND_SNAPSHOT];
    delete projected.recoveryCheckpoint;
    if (typeof projected.text === 'string' && projected.text.includes(RECOVERY_CHECKPOINT_MARKER)) {
      projected.text = projected.text.slice(0, projected.text.indexOf(RECOVERY_CHECKPOINT_MARKER));
    }
    if (
      typeof projected.persistedContent === 'string' &&
      projected.persistedContent.includes(RECOVERY_CHECKPOINT_MARKER)
    ) {
      projected.persistedContent = projected.persistedContent.slice(
        0,
        projected.persistedContent.indexOf(RECOVERY_CHECKPOINT_MARKER),
      );
    }
    if (
      projected.chatMessage &&
      typeof projected.chatMessage.content === 'string' &&
      projected.chatMessage.content.includes(RECOVERY_CHECKPOINT_MARKER)
    ) {
      projected.chatMessage = {
        ...projected.chatMessage,
        content: projected.chatMessage.content.slice(
          0,
          projected.chatMessage.content.indexOf(RECOVERY_CHECKPOINT_MARKER),
        ),
      };
    }
    return projected;
  }

  private async resolveReferenceContexts(
    item: AgentInputQueuedMessage,
  ): Promise<AgentInputSessionReferenceContext[]> {
    if (!item.sessionRefs || item.sessionRefs.length === 0) return [];
    if (item.trustedSessionReferenceContexts) return item.trustedSessionReferenceContexts;
    if (item.sessionReferencesRequireTrustedSnapshot) {
      log.warn('session reference snapshot unavailable; sending link text only', {
        clientId: item.clientId,
        referenceCount: item.sessionRefs.length,
      });
      return [];
    }
    try {
      return await (this.deps.resolveSessionReferences?.(item.sessionRefs, {
        inlineMessageKeys: collectInlineMessageReferenceKeys(item.agentReferences),
      }) ?? []);
    } catch (error) {
      log.warn('session reference enrichment skipped', {
        referenceCount: item.sessionRefs.length,
        error: errorMessage(error),
      });
      return [];
    }
  }

  private isDispatchBoundaryBusy(sessionId: string, state: SessionInputState): boolean {
    return (
      state.activeTurn !== null ||
      state.pendingExternalTerminalDone ||
      this.deps.isTurnRunning(sessionId) ||
      this.deps.isLiveTurnRunning?.(sessionId) === true ||
      this.deps.hasPendingInteraction(sessionId) ||
      state.queueAbortPending ||
      state.steeringQueueClientIds.length > 0
    );
  }

  private readObservedCurrentTurnTerminal(
    sessionId: string,
  ): NonNullable<AgentInputCoordinatorDeps['getObservedCurrentTurnTerminal']> extends (
    sessionId: string,
  ) => infer R
    ? R
    : undefined {
    try {
      return this.deps.getObservedCurrentTurnTerminal?.(sessionId);
    } catch {
      return undefined;
    }
  }

  private isSuppressedObservedError(
    sessionId: string,
    observed: ReturnType<AgentInputCoordinator['readObservedCurrentTurnTerminal']>,
  ): boolean {
    const suppressed = this.getState(sessionId).suppressedTerminalError;
    if (!suppressed || observed?.kind !== 'error') return false;
    if (typeof observed.generation !== 'number') return false;
    if (suppressed.generation !== observed.generation) return false;
    if (observed.reason !== suppressed.reason) return false;
    const liveInstanceId = readSessionInstanceId(this.deps.getTurnSessionIdentity?.(sessionId));
    return liveInstanceId !== null && liveInstanceId === suppressed.instanceId;
  }

  private consumeSuppressedObservedError(
    sessionId: string,
    observed: ReturnType<AgentInputCoordinator['readObservedCurrentTurnTerminal']>,
  ): boolean {
    if (!this.isSuppressedObservedError(sessionId, observed)) return false;
    this.getState(sessionId).suppressedTerminalError = null;
    return true;
  }

  private bindActiveTurnVendorGeneration(sessionId: string, active: ActiveTurn): void {
    if (typeof active.vendorTurnGeneration === 'number') return;
    const vendorGeneration = this.deps.getTurnGeneration?.(sessionId);
    active.vendorTurnGeneration =
      typeof vendorGeneration === 'number' ? vendorGeneration : null;
  }

  private captureReservedVendorGeneration(
    sessionId: string,
    active: ActiveTurn,
    generation: number,
  ): void {
    if (!this.isActiveTurnCurrent(sessionId, active)) return;
    active.vendorTurnGeneration = generation;
    active.reservedInstanceId = readSessionInstanceId(this.deps.getTurnSessionIdentity?.(sessionId));
    this.yieldSettledStopGeneration(sessionId, generation);
  }

  private yieldSettledStopGeneration(sessionId: string, reservedGeneration: number): void {
    const state = this.getState(sessionId);
    const stop = state.settledStop;
    if (!stop || stop.generation < reservedGeneration) return;
    if (stop.instanceId !== readSessionInstanceId(this.deps.getTurnSessionIdentity?.(sessionId))) return;
    state.settledStop = { ...stop, generation: reservedGeneration - 1 };
  }

  private markActiveTurnDispatched(sessionId: string, active: ActiveTurn): void {
    active.dispatchLifecycle = 'dispatched';
    this.bindActiveTurnVendorGeneration(sessionId, active);
    active.dispatchedInstanceId = readSessionInstanceId(this.deps.getTurnSessionIdentity?.(sessionId));
    const members = active.batchItems ?? (active.item ? [active.item] : []);
    active.deliveredInputs = members.map((member) => classifyDeliveredTurnInput(member, 'turn'));
    active.provenanceComplete = members.length > 0;
  }

  private observedMatchesBoundActiveTurn(
    active: ActiveTurn,
    observed: ReturnType<AgentInputCoordinator['readObservedCurrentTurnTerminal']>,
  ): boolean {
    if (!observed || observed.kind === 'none') return false;
    if (typeof observed.generation !== 'number') return false;
    if (typeof active.vendorTurnGeneration !== 'number') return false;
    return observed.generation === active.vendorTurnGeneration;
  }

  private boundObservedTerminalError(
    sessionId: string,
    active: ActiveTurn,
  ): {
    message: string;
    signals?: Omit<InterruptedTurnErrorSignals, 'message'>;
  } | null {
    const observed = this.readObservedCurrentTurnTerminal(sessionId);
    if (observed?.kind !== 'error') return null;
    if (!this.observedMatchesBoundActiveTurn(active, observed)) return null;
    if (this.isSuppressedObservedError(sessionId, observed)) return null;
    const signals: Omit<InterruptedTurnErrorSignals, 'message'> = {
      ...(observed.reason ? { reason: observed.reason } : {}),
      ...(observed.sdkError ? { sdkError: redactSensitiveText(observed.sdkError) } : {}),
      ...(typeof observed.errorStatus === 'number' ? { errorStatus: observed.errorStatus } : {}),
      ...(observed.toolLoop ? { toolLoop: observed.toolLoop } : {}),
      ...(observed.outputLimit ? { outputLimit: observed.outputLimit } : {}),
      ...(observed.actionRequired ? { actionRequired: observed.actionRequired } : {}),
    };
    return {
      message: redactSensitiveText(observed.message ?? 'Turn ended with an error'),
      ...(Object.keys(signals).length > 0 ? { signals } : {}),
    };
  }

  private shouldIgnoreUnownedTerminal(
    active: ActiveTurn,
    meta: { sessionTurnGeneration?: number } | undefined,
    observed: ReturnType<AgentInputCoordinator['readObservedCurrentTurnTerminal']>,
  ): boolean {
    if (typeof active.vendorTurnGeneration !== 'number') return false;
    if (typeof meta?.sessionTurnGeneration === 'number') {
      return meta.sessionTurnGeneration !== active.vendorTurnGeneration;
    }
    if (observed && observed.kind !== 'none' && typeof observed.generation === 'number') {
      return observed.generation !== active.vendorTurnGeneration;
    }
    return false;
  }

  private canReclaimLeftoverActiveTurn(sessionId: string, state: SessionInputState): boolean {
    const active = state.activeTurn;
    if (!active || !isActiveTurnDispatched(active)) return false;
    const present = this.deps.isLiveSessionPresent?.(sessionId);
    if (present === false) return true;
    if (present !== true) return false;
    const observed = this.readObservedCurrentTurnTerminal(sessionId);
    if (observed == null) return false;
    if (observed.kind === 'error') {
      return (
        this.isSuppressedObservedError(sessionId, observed) &&
        this.observedMatchesBoundActiveTurn(active, observed)
      );
    }
    if (observed.kind === 'done' && this.observedMatchesBoundActiveTurn(active, observed)) {
      return true;
    }
    return this.deps.isTurnRunning(sessionId) === true;
  }

  private readEngineTurn(sessionId: string, state: SessionInputState): EngineTurnRef {
    const generation = this.deps.getTurnGeneration?.(sessionId);
    return {
      activeTurn: state.activeTurn,
      instanceId: readSessionInstanceId(this.deps.getTurnSessionIdentity?.(sessionId)),
      generation: typeof generation === 'number' ? generation : null,
    };
  }

  private mustWaitForTerminalOfLaterTurn(
    sessionId: string,
    state: SessionInputState,
    source: EngineTurnRef,
  ): boolean {
    if (state.activeTurn === null || state.activeTurn === source.activeTurn) return false;
    if (compareEngineTurnIds(source, this.readEngineTurn(sessionId, state)) === 'same') return false;
    return this.deps.isLiveSessionPresent?.(sessionId) === true &&
      this.readObservedCurrentTurnTerminal(sessionId)?.kind === 'none';
  }

  private staleLiveIdleDelayMs(sessionId: string): number {
    return this.deps.isLiveSessionPresent?.(sessionId) === true &&
      this.readObservedCurrentTurnTerminal(sessionId)?.kind === 'none'
      ? UNOBSERVED_TERMINAL_GRACE_MS
      : SESSION_RUNNING_RETRY_DELAY_MS;
  }

  private canRecoverLeftoverActiveTurnError(
    sessionId: string,
    state: SessionInputState,
  ): boolean {
    const active = state.activeTurn;
    if (!active || !isActiveTurnDispatched(active)) return false;
    if (this.deps.isLiveSessionPresent?.(sessionId) !== true) return false;
    const observed = this.readObservedCurrentTurnTerminal(sessionId);
    return (
      observed?.kind === 'error' &&
      this.observedMatchesBoundActiveTurn(active, observed) &&
      !this.isSuppressedObservedError(sessionId, observed)
    );
  }

  private tryReconcileStaleDispatchBoundary(
    sessionId: string,
    state: SessionInputState,
  ): boolean {
    if (
      state.abortBoundaryToken ||
      state.queueAbortPending ||
      state.queueInteractionLocks.length > 0 ||
      state.steeringQueueClientIds.length > 0 ||
      state.pendingExternalTerminalDone ||
      this.deps.hasPendingInteraction(sessionId)
    ) {
      state.staleLiveIdleSinceMs = null;
      return false;
    }
    if (this.deps.isLiveTurnRunning?.(sessionId) !== false) {
      state.staleLiveIdleSinceMs = null;
      return false;
    }

    const leftoverActiveTurn = state.activeTurn !== null;
    const trackerBusy = this.deps.isTurnRunning(sessionId);
    const reclaimLeftover = leftoverActiveTurn && this.canReclaimLeftoverActiveTurn(sessionId, state);
    const recoverLeftoverError =
      leftoverActiveTurn && this.canRecoverLeftoverActiveTurnError(sessionId, state);
    if (leftoverActiveTurn && !reclaimLeftover && !recoverLeftoverError) {
      state.staleLiveIdleSinceMs = null;
      return false;
    }
    if (!trackerBusy && !reclaimLeftover && !recoverLeftoverError) {
      state.staleLiveIdleSinceMs = null;
      return false;
    }

    const delayMs = this.staleLiveIdleDelayMs(sessionId);
    const turn = this.readEngineTurn(sessionId, state);
    const timed = state.staleLiveIdleTurn;
    const ids = timed ? compareEngineTurnIds(timed, turn) : 'unknown';
    const turnChanged = timed !== null &&
      (ids === 'different' || (ids === 'unknown' && timed.activeTurn !== turn.activeTurn));
    if (state.staleLiveIdleSinceMs == null || state.staleLiveIdleDelayMs !== delayMs || turnChanged) {
      state.staleLiveIdleSinceMs = Date.now();
      state.staleLiveIdleDelayMs = delayMs;
      state.staleLiveIdleTurn = turn;
    }
    if (Date.now() - state.staleLiveIdleSinceMs < delayMs) {
      return false;
    }

    if (trackerBusy || reclaimLeftover || recoverLeftoverError) {
      const reconciled = this.deps.reconcileTurnIdle?.(sessionId) === true;
      if (!reconciled) return false;
    }
    if (recoverLeftoverError) {
      const observed = this.readObservedCurrentTurnTerminal(sessionId);
      const boundGeneration = state.activeTurn?.vendorTurnGeneration ?? null;
      const instanceId = readSessionInstanceId(this.deps.getTurnSessionIdentity?.(sessionId));
      log.warn('reconciling leftover dispatched activeTurn after vendor error', {
        sessionId,
        clientId: state.activeTurn?.item?.clientId ?? null,
        dispatchLifecycle: state.activeTurn?.dispatchLifecycle ?? null,
        boundGeneration,
      });
      state.staleLiveIdleSinceMs = null;
      const signals: Omit<InterruptedTurnErrorSignals, 'message'> = {
        ...(observed?.reason ? { reason: observed.reason } : {}),
        ...(observed?.sdkError ? { sdkError: redactSensitiveText(observed.sdkError) } : {}),
        ...(typeof observed?.errorStatus === 'number' ? { errorStatus: observed.errorStatus } : {}),
      };
      this.onTurnEvent(
        sessionId,
        'error',
        redactSensitiveText(observed?.message ?? 'Turn ended with an error'),
        Object.keys(signals).length > 0 ? signals : undefined,
      );
      if (typeof boundGeneration === 'number' && instanceId) {
        const latest = this.getState(sessionId);
        latest.fencedStaleTerminal = { instanceId, generation: boundGeneration };
      }
      return true;
    }
    if (reclaimLeftover) {
      const observed = this.readObservedCurrentTurnTerminal(sessionId);
      if (observed?.kind === 'error') {
        this.consumeSuppressedObservedError(sessionId, observed);
      }
      const boundGeneration = state.activeTurn?.vendorTurnGeneration ?? null;
      const instanceId = readSessionInstanceId(this.deps.getTurnSessionIdentity?.(sessionId));
      if (typeof boundGeneration === 'number' && instanceId) {
        state.fencedStaleTerminal = { instanceId, generation: boundGeneration };
      }
      log.warn('reconciling leftover dispatched activeTurn after vendor idle', {
        sessionId,
        clientId: state.activeTurn?.item?.clientId ?? null,
        dispatchLifecycle: state.activeTurn?.dispatchLifecycle ?? null,
        fencedStaleTerminal: state.fencedStaleTerminal,
      });
      state.activeTurn = null;
    }
    state.staleLiveIdleSinceMs = null;
    return true;
  }

  private isTurnSteerable(sessionId: string, state: SessionInputState): boolean {
    return state.activeTurn !== null || this.deps.isTurnRunning(sessionId);
  }

  private explainDrainBlockGate(
    sessionId: string,
    state: SessionInputState,
    releasing?: AgentInputRecovery,
    head = this.drainQueueHead(sessionId, state) ?? this.queueDispatchHead(state) ?? state.pendingQueue[0],
  ): string | null {
    if (this.queueRestorePromises.has(sessionId)) return 'queue-restore-in-progress';
    if (this.restoreAttempted.has(sessionId) && !this.restoredQueueSessions.has(sessionId))
      return 'queue-restore-failed';
    if (!head) return 'queue-empty';
    if (state.queuePausedByRestore && state.startupDispatch?.clientId === head.clientId) return 'queue-paused-by-restore';
    if (head.origin?.kind === 'orca' && requiresOrcaReportPersistence(head) && state.orcaReportsStopped) return 'orca-report-stopped';
    if (
      state.queuePaused &&
      !this.pauseBypassInputs.has(head) &&
      !(state.queuePausedByRestore && (this.restorePauseBypassItems.has(head)
        || this.restoredOrcaReports.has(head)))
    )
      return state.queuePausedByRestore ? 'queue-paused-by-restore' : 'queue-paused';
    if (head.held === true) return 'queue-head-held';
    if (isUncertainIsolatedQueueItem(head)) return 'queue-head-uncertain';
    if (this.isAutoBridgeDeferred(sessionId, head)) return 'remote-auto-bridge-sleep-deferred';
    if (state.queueAbortPending) return 'abort-pending';
    if (state.queueInteractionLocks.length > 0) return 'interaction-lock';
    if (state.steeringQueueClientIds.length > 0 || this.isInFlightPeerSteer(sessionId, head.clientId)) return 'steering-in-flight';
    if (state.recovery && state.recovery !== releasing) return 'recovery-pending';
    if (this.deps.hasPendingCredentialSwitch?.(sessionId)) return 'credential-switch-gate';
    if (this.isDispatchBoundaryBusy(sessionId, state)) return 'dispatch-boundary-busy';
    if (this.getDrainableCompact(sessionId, state)) return 'compact-first';
    if (this.botRouteIdleWaits.get(head)?.() === false) return 'bot-route-busy';
    if (this.botCapabilityRefreshWaits.get(head)?.waiting) return 'bot-capability-refresh';
    if (this.isQueueItemEditLocked(state, head.clientId)) return 'edit-lock';
    return null;
  }

  private selectDrainBatch(
    sessionId: string,
    state: SessionInputState,
    head: AgentInputQueuedMessage,
    isDeferred?: (item: AgentInputQueuedMessage) => boolean,
  ): AgentInputQueuedMessage[] {
    const targets = [head];
    if (this.blocksCombinedQueueDispatch(head)) return targets;
    const compact = state.pendingCompacts[0];
    const replay = this.replayBatches.get(head);
    const followerStart = state.pendingQueue.indexOf(head) + 1;
    if (replay) {
      for (const [index, item] of state.pendingQueue.slice(followerStart, followerStart + replay.followers.length).entries()) {
        if (item !== replay.followers[index] || this.blocksCombinedQueueDispatch(item) || isDeferred?.(item)
          || this.isQueueItemEditLocked(state, item.clientId)
          || this.isInFlightPeerSteer(sessionId, item.clientId)
          || this.isPendingSessionInputExpired(item)) break;
        if (compact && !compact.waitForClientIds.includes(item.clientId)) break;
        if (state.queuePaused && state.queuePausedByRestore && !this.restoredOrcaReports.has(item)) break;
        targets.push(item);
      }
      return targets;
    }
    const source = queuedTurnBatchSource(head);
    const individuallyDispatched = (item: AgentInputQueuedMessage) =>
      this.localSessionReconnectTargets.has(item) || this.acceptedHistoryReplays.has(item)
      || this.botRouteIdleWaits.has(item) || this.botCapabilityRefreshWaits.has(item)
      || this.remoteAccountFallbackUsed.has(item) || this.priorityInputs.has(item);
    if (!source || individuallyDispatched(head)) return targets;
    for (const item of state.pendingQueue.slice(followerStart)) {
      if (item.held === true) continue;
      if (targets.length >= QUEUE_BATCH_MAX_ITEMS || this.blocksCombinedQueueDispatch(item) || isDeferred?.(item)
        || this.isQueueItemEditLocked(state, item.clientId)
        || this.isInFlightPeerSteer(sessionId, item.clientId)
        || this.isPendingSessionInputExpired(item)) break;
      if (compact && !compact.waitForClientIds.includes(item.clientId)) break;
      if (individuallyDispatched(item)) break;
      if (queuedTurnBatchSource(item) !== source || !sameQueueBatchDispatchOptions(head, item)) break;
      if (state.queuePaused && state.queuePausedByRestore && !this.restoredOrcaReports.has(item)) break;
      if (queueBatchTextLength([...targets, item], source) > QUEUE_BATCH_MAX_CHARS) break;
      targets.push(item);
    }
    return targets;
  }

  private restoreBatchRows(
    state: SessionInputState,
    items: readonly AgentInputQueuedMessage[],
    queueOrder?: readonly string[],
  ): void {
    if (items.length === 0) return;
    if (!queueOrder || queueOrder.length === 0) {
      for (const item of [...items].reverse()) this.prependQueueHeadIfMissing(state, item);
      return;
    }
    const orderIndex = new Map<string, number>();
    queueOrder.forEach((clientId, index) => {
      if (!orderIndex.has(clientId)) orderIndex.set(clientId, index);
    });
    const originalIndex = (item: AgentInputQueuedMessage): number | null => {
      for (const id of [item.clientId, item.supersedesUserClientId, item.retrySourceClientId]) {
        if (id === undefined) continue;
        const index = orderIndex.get(id);
        if (index !== undefined) return index;
      }
      return null;
    };
    const placed: Array<{ item: AgentInputQueuedMessage; index: number; position: number }> = [];
    const unplaced: AgentInputQueuedMessage[] = [];
    items.forEach((item, position) => {
      if (state.pendingQueue.some((queued) => queued.clientId === item.clientId)) return;
      const index = originalIndex(item);
      if (index === null) unplaced.push(item);
      else placed.push({ item, index, position });
    });
    placed.sort((left, right) => left.index - right.index || left.position - right.position);
    for (const { item, index } of placed) {
      if (state.pendingQueue.some((queued) => queued.clientId === item.clientId)) continue;
      const known = state.pendingQueue.map((queued) => originalIndex(queued));
      const ranks = known.map((rank, position) => {
        if (rank !== null) return rank;
        return known.slice(position + 1).some((later) => later !== null)
          ? -1
          : Number.POSITIVE_INFINITY;
      });
      const insertAt = ranks.findIndex((rank) => rank !== null && rank > index);
      state.pendingQueue.splice(insertAt === -1 ? state.pendingQueue.length : insertAt, 0, item);
      this.clearDisplacedQueueHeadWait(state);
      this.prependPendingCompactWaitClientId(state, item.clientId);
    }
    for (const item of [...unplaced].reverse()) this.prependQueueHeadIfMissing(state, item);
  }

  private mayHoldStoredRow(active: ActiveTurn, member: AgentInputQueuedMessage): boolean {
    return active.batchPersistedClientIds?.has(member.clientId) === true
      || (active.persisting && active.persistingClientId === member.clientId);
  }

  private storedRowRetryCopy(sessionId: string, member: AgentInputQueuedMessage, confirmedPersisted: boolean): AgentInputQueuedMessage {
    const clientId = crypto.randomUUID();
    const draft: AgentInputQueuedMessage = {
      ...member,
      clientId,
      ...replayIdentity(member, false),
      chatMessage: { ...member.chatMessage, clientId, createdAt: new Date().toISOString() },
    };
    const copy = confirmedPersisted ? acceptTaskActionRecoveryCopy(member, draft) : draft;
    if (confirmedPersisted) {
      delete copy.expiresAtMs;
    } else {
      const guard = taskActionInputGuard(sessionId, member);
      if (guard) bindTaskActionInput(sessionId, copy, guard);
    }
    this.acceptedHistoryReplays.add(copy);
    return copy;
  }

  private requeueBatchMembers(
    sessionId: string,
    state: SessionInputState,
    active: ActiveTurn,
    members: readonly AgentInputQueuedMessage[],
  ): AgentInputQueuedMessage[] {
    const restored = members.map((member) => {
      if (!this.mayHoldStoredRow(active, member)) return member;
      const confirmedPersisted = active.batchPersistedClientIds?.has(member.clientId) === true;
      if (confirmedPersisted) {
        this.notifyUndispatchedUserTurn(sessionId, member, 'cancelled');
      }
      return this.storedRowRetryCopy(sessionId, member, confirmedPersisted);
    });
    this.restoreBatchRows(state, restored, active.queueOrderAtPickup);
    return restored;
  }

  private splitBatchBeforeDispatch(sessionId: string, state: SessionInputState, active: ActiveTurn, head: AgentInputQueuedMessage): void {
    const followers = active.batchItems?.filter(member => member !== head) ?? [];
    if (!followers.length) return;
    this.persistedBatchFollowers.delete(head);
    const restored = this.requeueBatchMembers(sessionId, state, active, followers);
    const replay = this.replayBatches.get(head);
    if (replay) {
      const replacements = new Map(followers.map((member, index) => [member, restored[index]!]));
      this.replayBatches.set(head, { ...replay,
        followers: replay.followers.map(member => replacements.get(member) ?? member) });
    }
    active.persisted = active.persisted || active.batchPersistedClientIds?.has(head.clientId) === true;
    active.batchItems = undefined;
    active.replyInputClientIds = undefined;
  }

  private requeueAfterRevokedMember(sessionId: string, state: SessionInputState, active: ActiveTurn, revoked: AgentInputQueuedMessage): boolean {
    const items = active.batchItems;
    if (!items || items.length < 2) return false;
    if (state.remoteStartupLease?.clientId === revoked.clientId) {
      this.cancelRemoteStartupLease(state, { clearProjection: true });
    }
    state.activeTurn = null;
    this.clearCredentialSwitchWait(state);
    this.persistedBatchFollowers.delete(items[0]!);
    const siblings = items.filter(item => item !== revoked);
    this.requeueBatchMembers(sessionId, state, active, siblings);
    this.notifyRejectedUserTurn(sessionId, revoked);
    if (this.mayHoldStoredRow(active, revoked)) this.notifyUndispatchedUserTurn(sessionId, revoked, 'cancelled');
    this.discardQueuedMessage(sessionId, revoked);
    if (isOrcaPeerDeliveryItem(revoked)) {
      void Promise.resolve(this.deps.onPeerDeliveryNotHandedOff?.(sessionId, revoked)).catch(() => undefined);
    }
    for (const sibling of siblings) {
      if (isOrcaPeerDeliveryItem(sibling)) {
        void Promise.resolve(this.deps.onPeerDeliveryNotHandedOff?.(sessionId, sibling)).catch(() => undefined);
      }
    }
    state.error = null;
    state.recovery = null;
    this.emit(sessionId);
    this.scheduleDrain(sessionId, 'batch-guard-revoked');
    this.deps.onQueueEmptied?.(sessionId);
    return true;
  }

  private drainQueueHead(
    sessionId: string,
    state: SessionInputState,
  ): AgentInputQueuedMessage | undefined {
    return state.pendingQueue.find(
      item => item.held !== true && !isUncertainIsolatedQueueItem(item) && !this.isAutoBridgeDeferred(sessionId, item),
    );
  }

  private drainRowAtFront(
    sessionId: string,
    state: SessionInputState,
    clientId: string | undefined,
  ): AgentInputQueuedMessage | undefined {
    if (clientId === undefined) return undefined;
    const head = this.drainQueueHead(sessionId, state);
    return head?.clientId === clientId ? head : undefined;
  }

  private getDrainableHead(
    sessionId: string,
    state: SessionInputState,
  ): AgentInputQueuedMessage | null {
    const head = this.drainQueueHead(sessionId, state);
    return head && this.explainDrainBlockGate(sessionId, state, undefined, head) === null ? head : null;
  }

  private getDrainableCompact(
    sessionId: string,
    state: SessionInputState,
  ): PendingCompactRequest | null {
    if (this.queueRestorePromises.has(sessionId)) return null;
    if (this.restoreAttempted.has(sessionId) && !this.restoredQueueSessions.has(sessionId))
      return null;
    const first = state.pendingCompacts[0];
    if (!first) return null;
    if (!this.isCompactRunnable(state, first)) return null;
    if (state.queuePaused) return null;
    if (state.queueAbortPending) return null;
    if (state.queueInteractionLocks.length > 0) return null;
    if (state.steeringQueueClientIds.length > 0) return null;
    if (state.recovery) return null;
    if (this.deps.hasPendingCredentialSwitch?.(sessionId)) return null;
    if (this.isDispatchBoundaryBusy(sessionId, state)) return null;
    return first;
  }

  private isOwnerChatInput(item: AgentInputQueuedMessage): boolean {
    return this.isOwnerTakeoverInput(item)
      && isDeviceInputSource(item)
      && !item.originalSyntheticTrigger
      && !isHostGeneratedSteerItem(item)
      && !isRemoteExecBackgroundWakeupClientId(item.clientId)
      && item.silent !== true
      && !item.directSessionRecovery && !item.peerInbox && !item.channelGuestInput && !item.feishuGuestScope;
  }

  private getBackgroundWaitSteerHead(
    sessionId: string,
    state: SessionInputState,
  ): AgentInputQueuedMessage | null {
    if (this.deps.isAwaitingBackgroundTasks?.(sessionId) !== true) return null;
    if (this.deps.hasPendingAgentSwitch?.(sessionId) === true) return null;
    if (this.deps.supportsSameTurnSteer?.(sessionId) === false) return null;
    const head = this.drainQueueHead(sessionId, state);
    if (!head || this.backgroundWaitSteerAttempts.has(head) || !this.isOwnerChatInput(head)) return null;
    if (this.explainDrainBlockGate(sessionId, state, undefined, head) !== 'dispatch-boundary-busy') return null;
    if (this.isControlSteerBlocked(sessionId, state, head, { fromQueue: true, ownSteer: false })) return null;
    if (this.botRouteIdleWaits.has(head) || this.botCapabilityRefreshWaits.has(head)) return null;
    if (state.pendingCompacts.some((compact) => this.isCompactRunnable(state, compact))) return null;
    if (state.activeTurn?.pendingTerminalEvent || state.activeTurn?.stopped) return null;
    if (head.createOpts.planMode === true && state.activeTurn?.item?.createOpts.planMode !== true) return null;
    return head;
  }

  private async steerDuringBackgroundWait(
    sessionId: string,
    item: AgentInputQueuedMessage,
  ): Promise<void> {
    this.backgroundWaitSteerAttempts.add(item);
    const expectedTurnSession = this.deps.getTurnSessionIdentity?.(sessionId) ?? undefined;
    const expectedTurnGeneration = this.deps.getTurnGeneration?.(sessionId) ?? undefined;
    const observed = await this.resumeDrainAfterSteer(sessionId, () =>
      this.steerObserved(sessionId, item, {
        removeFromQueue: true,
        fallbackToTurn: false,
        expectedTurnSession,
        expectedTurnGeneration,
        controlInput: { fromQueue: true },
      }),
    ).catch((error: unknown): SteerObservation & { accepted: boolean } => {
      log.warn('background-wait steer failed', {
        sessionId,
        clientId: item.clientId,
        error: errorMessage(error),
      });
      return {
        accepted: false,
        attempted: true,
        policyBlocked: false,
        providerAccepted: null,
        controlBlockedBeforeDispatch: false,
      };
    });
    if (!observed.accepted && observed.controlBlockedBeforeDispatch) {
      this.backgroundWaitSteerAttempts.delete(item);
    }
    log.info('background-wait steer settled', {
      sessionId,
      clientId: item.clientId,
      accepted: observed.accepted,
    });
    if (!observed.accepted) this.scheduleDrain(sessionId, 'background-wait-steer-not-accepted');
  }

  private scheduleDrain(sessionId: string, reason: string): void {
    const state = this.getState(sessionId);
    if (state.drainScheduled) return;
    state.drainScheduled = true;
    const scheduledState = state;
    const drainWakeupGeneration = state.drainWakeupGeneration;
    queueMicrotask(() => {
      const latest = this.getState(sessionId);
      if (latest !== scheduledState || latest.drainWakeupGeneration !== drainWakeupGeneration)
        return;
      latest.drainScheduled = false;
      void this.drain(sessionId, reason);
    });
  }

  private cancelScheduledDrain(state: SessionInputState): void {
    if (!state.drainScheduled) return;
    state.drainScheduled = false;
    state.drainWakeupGeneration += 1;
  }

  private describeQueueBehindDispatch(
    sessionId: string,
    head: AgentInputQueuedMessage,
  ): string | null {
    try {
      const { pendingQueue } = this.getState(sessionId);
      const retryBoundary = pendingQueue.findIndex(item => this.hasCodexAccountReadRetry(item));
      const visibleQueue = retryBoundary < 0 ? pendingQueue : pendingQueue.slice(0, retryBoundary);
      return this.deps.describeQueueBehindDispatch?.(sessionId, head, visibleQueue) ?? null;
    } catch (error) {
      log.warn('queue note skipped', {
        sessionId,
        clientId: head.clientId,
        errorName: error instanceof Error ? error.name : typeof error,
      });
      return null;
    }
  }

  private isAutoBridgeDeferred(sessionId: string, item: AgentInputQueuedMessage): boolean {
    return item.origin?.kind === 'orca' && item.origin.autoBridge === true &&
      this.deps.remoteAutoBridgeWake?.shouldDefer(sessionId, item) === true;
  }

  releaseRemoteAutoBridgeWaits(): void {
    for (const sessionId of this.remoteAutoBridgeWaits.keys()) this.releaseRemoteAutoBridgeWait(sessionId);
  }

  private releaseRemoteAutoBridgeWait(sessionId: string): void {
    const unsubscribe = this.remoteAutoBridgeWaits.get(sessionId);
    this.remoteAutoBridgeWaits.delete(sessionId);
    unsubscribe?.();
  }

  private reconcileDisplacedWakeQueueHeadRecovery(sessionId: string, state: SessionInputState): boolean {
    const recovery = state.recovery;
    if (
      recovery?.kind !== 'queue-head' ||
      !this.undispatchedQueueHeadRecoveries.has(recovery) ||
      this.drainRowAtFront(sessionId, state, recovery.clientId)
    ) {
      return false;
    }
    const nextHead = this.drainQueueHead(sessionId, state);
    if (nextHead?.origin?.kind !== 'orca' || !nextHead.origin.autoBridge || nextHead.clientId === recovery.clientId) return false;
    if (this.wakeReplayBlockedRecoveries.has(recovery)) {
      const failed = state.pendingQueue.find(row => row.clientId === recovery.clientId);
      if (!failed || failed.held) return false;
      this.movePreparedItemToQueueFront(state, failed);
      return true;
    }
    this.cancelRemoteStartupLease(state, { clearProjection: true });
    state.autoResumePending = null;
    state.autoResumeAttemptToken = null;
    state.usageLimitWait = null;
    state.networkRecoveryWait = null;
    state.error = null;
    clearErrorProjectionSignals(state);
    state.stickyError = null;
    state.recovery = null;
    this.supersedePendingAutoResumeRecoveries(sessionId);
    return true;
  }

  private watchRemoteAutoBridgeWake(sessionId: string, state: SessionInputState): void {
    const wake = this.deps.remoteAutoBridgeWake;
    if (!wake || this.remoteAutoBridgeWaits.has(sessionId)
      || !state.pendingQueue.some(item => item.held !== true && this.isAutoBridgeDeferred(sessionId, item))) return;
    const unsubscribe = wake.subscribeAwake(() => {
      if (this.remoteAutoBridgeWaits.get(sessionId) !== unsubscribe) return;
      this.releaseRemoteAutoBridgeWait(sessionId);
      const latest = this.states.get(sessionId);
      if (latest) {
        const displaced = this.reconcileDisplacedQueueHeadWaits(sessionId, latest);
        const displacedRecovery = this.reconcileDisplacedWakeQueueHeadRecovery(sessionId, latest);
        if (displaced.queueHeadWait || displaced.remoteStartupLease || displaced.credentialSwitchWait || displacedRecovery) {
          this.emit(sessionId);
        }
      }
      this.scheduleDrain(sessionId, 'remote-auto-bridge-awake');
    });
    this.remoteAutoBridgeWaits.set(sessionId, unsubscribe);
  }

  private async drain(sessionId: string, reason: string): Promise<void> {
    const state = this.getState(sessionId);
    if (this.isSharedReconnectPending(sessionId) || this.deps.mayStartQueuedDispatch?.(sessionId) === false) {
      this.watchBlockedDispatch(sessionId, state);
      return;
    }
    this.watchRemoteAutoBridgeWake(sessionId, state);
    if (state.activeTurn?.liveQuotaSendPending) return;
    state.steerBlockedDrainContext =
      state.steeringQueueClientIds.length > 0 || this.hasInFlightPeerSteer(sessionId)
        ? AsyncLocalStorage.snapshot()
        : null;
    const compact = this.getDrainableCompact(sessionId, state);
    if (compact) {
      state.staleLiveIdleSinceMs = null;
      state.pendingCompacts = state.pendingCompacts.slice(1);
      await this.dispatchCompact(sessionId, compact, reason);
      return;
    }
    const drainHead = this.getDrainableHead(sessionId, state);
    if (!drainHead) {
      const backgroundWaitHead = this.getBackgroundWaitSteerHead(sessionId, state);
      if (backgroundWaitHead) {
        await this.steerDuringBackgroundWait(sessionId, backgroundWaitHead);
        return;
      }
      const hasRunnableWork =
        this.drainQueueHead(sessionId, state) !== undefined ||
        state.pendingCompacts.some((item) => this.isCompactRunnable(state, item));
      if (
        hasRunnableWork &&
        this.isDispatchBoundaryBusy(sessionId, state) &&
        this.tryReconcileStaleDispatchBoundary(sessionId, state)
      ) {
        this.scheduleDrain(sessionId, 'reconcile-stale-idle');
        return;
      }
      if (hasRunnableWork && state.staleLiveIdleSinceMs != null) {
        this.scheduleSessionRunningRetry(sessionId, 'stale-live-idle-confirm');
      } else if (!hasRunnableWork) {
        state.staleLiveIdleSinceMs = null;
      }
      const gate = this.explainDrainBlockGate(sessionId, state);
      if (gate === 'credential-switch-gate') this.watchBlockedDispatch(sessionId, state);
      if (gate !== null && gate !== 'queue-empty') {
        const headClientId = state.pendingQueue[0]?.clientId ?? null;
        const details = {
          sessionId,
          reason,
          gate,
          queueLength: state.pendingQueue.length,
          headClientId,
          queuePaused: state.queuePaused,
          queuePausedByRestore: state.queuePausedByRestore,
          queueRestoreInProgress: this.queueRestorePromises.has(sessionId),
          recoveryKind: state.recovery?.kind ?? null,
          hasActiveTurn: state.activeTurn !== null,
          turnRunning: this.deps.isTurnRunning(sessionId),
          credentialSwitchGate: this.deps.hasPendingCredentialSwitch?.(sessionId) === true,
        };
        if (gate === 'queue-restore-failed') {
          log.info('drain blocked', details);
        } else {
          log.debug('drain blocked', details);
          const now = Date.now();
          const prev = this.lastDrainBlockedInfo.get(sessionId);
          if (
            !prev ||
            prev.gate !== gate ||
            prev.headClientId !== headClientId ||
            now - prev.atMs >= AgentInputCoordinator.DRAIN_BLOCKED_INFO_INTERVAL_MS
          ) {
            this.lastDrainBlockedInfo.set(sessionId, { gate, headClientId, atMs: now });
            log.info('drain blocked', details);
          }
        }
      } else {
        this.lastDrainBlockedInfo.delete(sessionId);
      }
      this.scheduleExternalTurnRetryIfNeeded(sessionId, state, `drain-blocked:${reason}`);
      return;
    }
    this.lastDrainBlockedInfo.delete(sessionId);
    if (this.expirePendingSessionInput(sessionId, drainHead)) return;
    if (this.isUnverifiedCodexAccountReadRetry(drainHead)
      && !this.explicitlyResumedUnverifiedCodex.delete(drainHead)) {
      state.queuePaused = true;
      state.queuePausedByRestore = false;
      this.emit(sessionId);
      return;
    }
    this.botRouteIdleWaits.delete(drainHead);
    const refreshVersion = state.botCapabilityRefreshVersion;
    const items = this.selectDrainBatch(sessionId, state, drainHead, item => this.isAutoBridgeDeferred(sessionId, item));
    const skippedDeferredReport = this.queueDispatchHead(state) !== drainHead;
    const queueOrderAtPickup = state.pendingQueue.map((item) => item.clientId);
    const replay = this.replayBatches.get(drainHead);
    const bypassQueuePause = this.pauseBypassInputs.has(drainHead);
    let head = drainHead;
    for (const item of items) {
      this.pauseBypassInputs.delete(item);
      this.queuedRemoteCompatRefusals.delete(item);
      this.persistedBatchFollowers.delete(item);
    }
    state.staleLiveIdleSinceMs = null;
    const dispatchedItems = new Set(items);
    state.pendingQueue = state.pendingQueue.filter((item) => !dispatchedItems.has(item));
    if (state.pendingQueue.length === 0 && state.pendingCompacts.length === 0) {
      state.queuePaused = false;
      state.queuePausedByRestore = false;
    }
    for (const item of items) this.removePendingCompactWaitClientId(state, item.clientId);
    if (!state.stickyError) {
      state.error = null;
      clearErrorProjectionSignals(state);
    }
    state.recovery = null;
    this.invalidateAbortBoundaryForNewTurn(state);
    const active: ActiveTurn = {
      item: head,
      queueOrderAtPickup,
      skippedDeferredReport,
      ...(bypassQueuePause ? { bypassQueuePause } : {}),
      ...(items.length > 1 ? { batchItems: items, batchPersistedClientIds: new Set<string>(),
        replyInputClientIds: items.map(item => item.clientId) } : {}),
      delivery: 'turn',
      messageUuid: crypto.randomUUID(),
      createdAt: new Date().toISOString(),
      generation: state.generation,
      clearBoundaryMs: state.clearBoundaryMs,
      persisted: false,
      persisting: false,
      sendStarted: false,
      dispatchLifecycle: 'preparing',
      pendingTerminalEvent: null,
      continuationOwnerClientId: isUiContinuationItem(head) ? head.clientId : null,
      vendorTurnGeneration: null,
    };
    state.activeTurn = active;
    this.emit(sessionId);

    const batchAttempt: QueuedTurnBatchAttempt = { handedToVendor: false, accepted: false };
    const sendDiagnostic: { rejection?: RemoteSendFailure } = {};
    let appMessageGuardRejected = false;
    let revokedBatchItem: AgentInputQueuedMessage | undefined;
    const logTaskActionRevocation = (item: AgentInputQueuedMessage, error: unknown, stage: 'pre-check' | 'before-persistence'): boolean => {
      const errorCode = taskActionRevocationCode(error);
      if (!errorCode) return false;
      log.info('discarding revoked task action input before dispatch', {
        sessionId, clientId: item.clientId, reason: errorCode, errorCode, stage,
      });
      return true;
    };
    let sharedSessionReconnectUndispatched = false;
    const liveQuotaRecovery = !this.localSessionReconnectTargets.has(head) && !head.autoResume
      && (!head.originalSyntheticTrigger || head.originalSyntheticTrigger === 'continue')
      ? this.captureLiveQuotaRecovery?.(sessionId) : undefined;
    const liveQuotaController = liveQuotaRecovery ? new AbortController() : undefined;
    active.reconnectRecovery = liveQuotaController;
    active.liveQuotaSendPending = !!liveQuotaRecovery;
    try {
      if (state.pendingSteerRetractions.length > 0 && items.some((item) => isOrcaPeerDeliveryItem(item))) {
        await Promise.allSettled([...state.pendingSteerRetractions]);
        if (!this.isActiveTurnCurrent(sessionId, active)) return;
      }
      for (const item of items) {
        if (!item.orcaPeerDelivery?.reclaimedUnconsumedSteer || !item.orcaPeerDelivery.reclaimedSteerUuid) continue;
        await this.finishSteerRetraction(sessionId, item);
        if (!this.isActiveTurnCurrent(sessionId, active)) return;
      }
      const peerReceiptStates = new Map<AgentInputQueuedMessage, Exclude<PeerDeliveryReceiptState, 'uncertain'>>();
      for (const item of items) {
        if (!isOrcaPeerDeliveryItem(item)) continue;
        const receiptState = await this.probePeerDeliveryReceipt(sessionId, item.clientId);
        if (!this.isActiveTurnCurrent(sessionId, active)) return;
        if (receiptState === 'read-error') {
          throw new Error('Peer delivery receipt check unavailable');
        }
        peerReceiptStates.set(item, receiptState);
      }
      for (const item of [...items]) {
        const receiptState = peerReceiptStates.get(item);
        if (receiptState !== 'accepted' && receiptState !== 'removed' && receiptState !== 'merged') continue;
        if (receiptState === 'accepted') {
          this.getState(sessionId).settledUncertainPeerClientIds.add(item.clientId);
        }
        items.splice(items.indexOf(item), 1);
        active.item = items[0] ?? null;
        active.replyInputClientIds = items.map(member => member.clientId);
        this.discardQueuedMessage(sessionId, item);
        if (items.length === 0) {
          this.getState(sessionId).activeTurn = null;
          this.emit(sessionId);
          this.scheduleDrain(sessionId, 'peer-receipt-dedup');
          this.deps.onQueueEmptied?.(sessionId);
          return;
        }
        head = items[0]!;
        this.emit(sessionId);
      }
      for (const item of [...items]) {
        if (!isOrcaPeerDeliveryItem(item) || !this.deps.validatePeerDequeue) continue;
        let verdict: { action: 'allow'; updatedText?: string } | { action: 'discard'; reason: string } | { action: 'defer'; reason: string };
        try {
          verdict = await this.deps.validatePeerDequeue(sessionId, item, 'turn');
        } catch {
          verdict = { action: 'defer', reason: 'STORAGE_UNAVAILABLE' };
        }
        if (!this.isActiveTurnCurrent(sessionId, active)) return;
        if (verdict.action === 'defer') {
          throw new Error(`Peer dequeue verification unavailable: ${verdict.reason}`);
        }
        if (verdict.action === 'discard') {
          items.splice(items.indexOf(item), 1);
          active.item = items[0] ?? null;
          active.replyInputClientIds = items.map(member => member.clientId);
          this.discardQueuedMessage(sessionId, item);
          if (items.length === 0) {
            this.getState(sessionId).activeTurn = null;
            this.emit(sessionId);
            this.scheduleDrain(sessionId, 'peer-dequeue-discarded');
            this.deps.onQueueEmptied?.(sessionId);
            return;
          }
          head = items[0]!;
          this.emit(sessionId);
          continue;
        }
        if (
          verdict.updatedText !== undefined
          && verdict.updatedText !== (item.origin?.kind === 'orca' ? item.origin.displayText : undefined)
        ) {
          const rebuilt = rebuildQueuedOrcaPeerMessage(item, verdict.updatedText);
          Object.assign(item, rebuilt);
        }
      }
      for (const item of [...items]) {
        const guard = taskActionInputGuard(sessionId, item);
        if (!guard) continue;
        const rejection = await guard().then(() => null, (error: unknown) => ({ error }));
        if (!this.isActiveTurnCurrent(sessionId, active)) return;
        if (!rejection) continue;
        if (!logTaskActionRevocation(item, rejection.error, 'pre-check')) throw rejection.error;
        if (items.length === 1) {
          this.discardRevokedAppInput(sessionId, active, item);
          return;
        }
        items.splice(items.indexOf(item), 1);
        head = items[0]!;
        active.item = head;
        active.replyInputClientIds = items.map(member => member.clientId);
        const revokedState = this.getState(sessionId);
        if (revokedState.remoteStartupLease?.clientId === item.clientId) {
          this.cancelRemoteStartupLease(revokedState, { clearProjection: true });
        }
        this.notifyRejectedUserTurn(sessionId, item);
        this.discardQueuedMessage(sessionId, item);
        this.emit(sessionId);
      }
      for (const item of [...items]) {
        if (!item.bypassGhostHooks && this.deps.screenUserMessage) {
          const verdict = await this.deps.screenUserMessage(
            sessionId,
            getAgentFacingText(item),
            item,
          );
          if (!this.isActiveTurnCurrent(sessionId, active)) return;
          if (verdict.action === 'block') {
            items.splice(items.indexOf(item), 1);
            active.item = items[0] ?? null;
            active.replyInputClientIds = items.map(member => member.clientId);
            const blockedState = this.getState(sessionId);
            if (blockedState.remoteStartupLease?.clientId === item.clientId) {
              this.cancelRemoteStartupLease(blockedState, { clearProjection: true });
            }
            this.deps.onUserMessageBlocked?.(sessionId, item, verdict);
            this.notifyRejectedUserTurn(sessionId, item);
            this.discardQueuedMessage(sessionId, item);
            if (items.length === 0) {
              this.getState(sessionId).activeTurn = null;
              this.emit(sessionId);
              this.scheduleDrain(sessionId, 'ghost-hook-blocked');
              return;
            }
            head = items[0]!;
            this.emit(sessionId);
            continue;
          }
          if (verdict.action === 'rewrite') {
            const originalText = item.text;
            applyGhostMessageRewrite(sessionId, item, verdict.text);
            this.localSessionReconnectTargets.delete(item);
            revokeTrustedDesktopQueuedOrigin(item);
            this.deps.onUserMessageRewritten?.(sessionId, item, {
              ghostId: verdict.ghostId,
              ghostName: verdict.ghostName,
              text: verdict.text,
              originalText,
            });
          }
        }
        this.deps.assertQueuedInputAdmissible?.(item);
        if (this.deps.refreshAgentReferencesBeforeDispatch) {
          await this.deps.refreshAgentReferencesBeforeDispatch(item);
          if (!this.isActiveTurnCurrent(sessionId, active)) return;
        }
      }
      head = items[0]!;
      const screenedSource = replay?.source ?? queuedTurnBatchSource(head);
      const boundary = replay ? -1 : items.findIndex((item, index) => index > 0 &&
        (!screenedSource || queuedTurnBatchSource(item) !== screenedSource || !sameQueueBatchDispatchOptions(head, item)));
      if (boundary > 0) {
        this.restoreBatchRows(state, items.splice(boundary), active.queueOrderAtPickup);
        active.replyInputClientIds = items.map(item => item.clientId);
        this.emit(sessionId);
      }
      const sdkSessionId = await this.deps.getSdkSessionId(sessionId).catch(() => undefined);
      if (!this.isActiveTurnCurrent(sessionId, active)) return;
      const makerMessages = new Map<AgentInputQueuedMessage, AgentInputMakerMessage>();
      const referenceContextsByItem = new Map<AgentInputQueuedMessage, AgentInputSessionReferenceContext[]>();
      for (const item of items) {
        const referenceContexts = await this.resolveReferenceContexts(item);
        const deliveryHint = item.toolsDisabled ? undefined : this.deps.sendToSessionHint?.(sessionId, 'send');
        const sendToSession = deliveryHint instanceof Promise ? await deliveryHint : deliveryHint;
        referenceContextsByItem.set(item, referenceContexts);
        if (!this.isActiveTurnCurrent(sessionId, active)) return;
        item.persistedContent = attachSessionReferenceMetadata(item.persistedContent, referenceContexts);
        const message = buildMakerUserMessage(item, referenceContexts, {
          sendToSession,
          sessionRead: this.deps.sessionReadHint?.(sessionId, 'send'),
        });
        makerMessages.set(item, this.restoredUnconfirmedBatch.has(item)
          ? appendNoteToMakerUserMessage(message, orcaDuplicateNotice(item)) : message);
      }
      for (let i = 1; i < items.length; i++) {
        const candidate = combineQueuedTurnMessages(items.slice(0, i + 1).map(item => makerMessages.get(item)!),
          screenedSource);
        const content = typeof candidate === 'string' ? candidate : candidate.content;
        const chars = typeof content === 'string' ? content.length
          : content.reduce((sum, block) => sum + (typeof block.text === 'string' ? block.text.length : 0), 0);
        if (chars > QUEUE_BATCH_MAX_CHARS) {
          const remainder = items.splice(i);
          this.restoreBatchRows(state, remainder, active.queueOrderAtPickup);
          for (const item of remainder) makerMessages.delete(item);
          active.replyInputClientIds = items.map(item => item.clientId);
          this.emit(sessionId);
          break;
        }
      }
      for (const item of items) this.freshSessionInputs.delete(item);
      const reports = items.filter(requiresOrcaReportPersistence);
      const journalBatch = !!this.deps.awaitQueuePersistence && items.every(item => item.origin?.kind === 'orca')
        && (items.length > 1 || items.some(item => this.orcaBatchDispatch.has(item)));
      if (journalBatch) {
        for (const item of items) {
          if (!this.restoredUnconfirmedBatch.has(item)) this.orcaBatchDispatch.set(item, 'preparing');
        }
      }
      if (reports.length || journalBatch) {
        for (const item of reports) if (item.orcaReportDelivery) item.orcaReportDelivery.recoveryBlocked = true;
        this.maybePersistQueueSnapshot(sessionId);
        if (reports.some(item => item.orcaReportDeliveryFence || item.mergedDeliveryClientIds?.length)
          && !this.deps.awaitQueuePersistence) throw new Error('Durable input is unavailable');
        await this.deps.awaitQueuePersistence?.(sessionId);
        if (!this.isActiveTurnCurrent(sessionId, active)) return;
      }
      const combinedMessage = combineQueuedTurnMessages([...makerMessages.values()],
        screenedSource);
      const headOrigin = head.origin;
      const noteHead = screenedSource === 'orca-worker-report' && headOrigin?.kind === 'orca'
        && items.some(item => item.origin?.kind !== 'orca' || item.origin.senderSessionId !== headOrigin.senderSessionId)
        ? { ...head, origin: { ...headOrigin, senderSessionId: undefined } }
        : head;
      const recoveryNote = this.reconnectRecoveryNotes.get(head);
      const queueNote = this.describeQueueBehindDispatch(sessionId, noteHead);
      const appExitGuidance = head.text === CONTINUE_AFTER_APP_EXIT_PROMPT ? INTERRUPTED_TOOL_RESULT_GUIDANCE : undefined;
      const withQueueNotes = (message: AgentInputMakerMessage) => {
        const withAppExitGuidance = appendNoteToMakerUserMessage(message, appExitGuidance);
        return appendNoteToMakerUserMessage(appendNoteToMakerUserMessage(withAppExitGuidance, recoveryNote), queueNote);
      };
      const wireUserMessage = withQueueNotes(combinedMessage);
      const currentRuntime = this.deps.getTurnSessionIdentity?.(sessionId) ?? null;
      if (currentRuntime && this.poisonedAcpRuntimeSessions.has(currentRuntime)) {
        this.poisonedAcpRuntimeSessions.delete(currentRuntime);
        try {
          await this.deps.closeSessionForRebuild(sessionId);
        } catch (err) {
          log.warn('poisoned ACP runtime rebuild before dispatch failed', {
            sessionId,
            error: errorMessage(err),
          });
        }
        if (!this.isActiveTurnCurrent(sessionId, active)) return;
      }
      if (this.codexSharedLinkRetryItems.delete(head)) {
        try {
          await this.deps.retryCodexSharedAuthLink?.();
        } catch (err) {
          log.warn('manual codex shared auth link retry failed', {
            sessionId,
            error: errorMessage(err),
          });
        }
        if (!this.isActiveTurnCurrent(sessionId, active)) return;
      }
      active.sendStarted = true;
      active.dispatchLifecycle = 'sending';
      for (const item of items) {
        if (!isOrcaPeerDeliveryItem(item) || !this.deps.validatePeerDequeue) continue;
        let verdict: { action: 'allow'; updatedText?: string } | { action: 'discard'; reason: string } | { action: 'defer'; reason: string };
        try {
          verdict = await this.deps.validatePeerDequeue(sessionId, item, 'turn');
        } catch {
          verdict = { action: 'defer', reason: 'STORAGE_UNAVAILABLE' };
        }
        if (!this.isActiveTurnCurrent(sessionId, active)) return;
        if (verdict.action === 'defer') {
          throw new Error(`Peer dequeue verification unavailable: ${verdict.reason}`);
        }
        if (verdict.action === 'discard') {
          if (this.requeueAfterRevokedMember(sessionId, state, active, item)) return;
          this.discardRevokedAppInput(sessionId, active, item);
          return;
        }
      }
      const preVendorDispatchAt = Math.max(0, Date.now() - 1);
      const appMessageGuard = queuedAppMessageGuard(head);
      const taskActionGuards = items.map(item => ({ item, guard: taskActionInputGuard(sessionId, item) }));
      const orcaGuard = head.origin?.kind === 'orca' ? this.deps.assertQueuedOrcaAuthority : undefined;
      const reconnectTarget = this.localSessionReconnectTargets.get(head);
      const existingReconnect = this.manualUiInputs.has(head) || !!reconnectTarget;
      const reopenQuota = !head.autoResume && !head.originalSyntheticTrigger
        && (this.manualUiInputs.has(head) || !!head.orcaReportDelivery)
        && head.createOpts?.agentKind === 'claude-code' && !head.createOpts.remoteHostId
        && currentRuntime && 'agentDeviceId' in currentRuntime
        && typeof currentRuntime.agentDeviceId === 'string'
        && isProviderShareAgentDeviceId(currentRuntime.agentDeviceId);
      const reconnectRecovery = liveQuotaController ?? (existingReconnect || reopenQuota ? new AbortController() : undefined);
      const acceptedClientIds = reconnectRecovery ? new Set<string>() : undefined;
      active.reconnectRecovery = reconnectRecovery;
      const schedulerRunSignal = reconnectRecovery && head.origin?.kind === 'scheduler'
        ? this.deps.getSchedulerRunSignal?.(sessionId, head)
        : undefined;
      const routeAtSend = state.queuedRoute;
      const persistRow = (item: AgentInputQueuedMessage): NonNullable<AgentInputSendOpts['persistUserMessage']> => ({
          [AUTO_REVIEW_SOURCE_CONTENT]: typeof item.autoReviewUserText === 'string' ? item.autoReviewUserText : undefined,
          ...(typeof item.autoReviewUserText === 'object' ? { [FORWARDED_REQUEST_RECEIPT]: item.autoReviewUserText } : {}),
          ...(item.botTaskCoordination ? { botTaskCoordination: item.botTaskCoordination } : {}),
          ...(item.sharedTaskAuthor ? { sharedTaskAuthor: item.sharedTaskAuthor } : {}),
          ...(item.silent ? { silentInput: true as const } : {}),
          ...(item.voiceDictation === true ? { voiceDictation: true as const } : {}),
          ...(item.sourcePlugin ? { sourcePlugin: item.sourcePlugin } : {}),
          clientId: item.clientId,
          content: item.persistedContent,
          agentFacingWireContent: makerMessages.get(item),
          sdkSessionId,
          delivery: active.delivery,
          expectedClearBoundaryMs: active.clearBoundaryMs,
          expectedInputGeneration: active.generation,
          ...(item.autoResume ? { autoResume: true } : {}),
          ...(item.replayOf ? { handoffRetryClientId: item.replayOf.clientId } : {}),
          ...(isAutomaticInputReplay(item) ? { automaticReplaySourceClientId: visibleReplayClientId(item) } : {}),
          ...(item.autoResumeInfo ? { autoResumeInfo: item.autoResumeInfo } : {}),
          ...(item.recoveryCheckpoint ? { recoveryCheckpoint: item.recoveryCheckpoint } : {}),
          ...(item.origin ? { origin: item.origin } : {}),
          shouldBroadcast: () =>
            this.isTurnGenerationCurrent(sessionId, active) && !active.unpersistedStoppedSettled,
          onPersisting: () => {
            this.notifyUserMessagePersisting(sessionId, item);
            if (this.isTurnGenerationCurrent(sessionId, active)) {
              active.persisting = true;
              active.persistingClientId = item.clientId;
            }
          },
          onPersisted: async (signal, attachments) => {
            const firstAcceptance = !acceptedClientIds?.has(item.clientId);
            if (firstAcceptance && attachments?.sessionId === sessionId && attachments.clientId === item.clientId &&
                this.isActiveTurnCurrent(sessionId, active)) {
              applyPersistedAttachments(item, attachments.content, attachments.bySource);
            }
            if (firstAcceptance) this.notifyUserMessagePersisted(sessionId, item);
            if (this.isTurnGenerationCurrent(sessionId, active)) {
              active.batchPersistedClientIds?.add(item.clientId);
              active.persisted = !active.batchItems || active.batchItems.every(member =>
                active.batchPersistedClientIds?.has(member.clientId));
              if (active.batchItems && screenedSource) {
                this.persistedBatchFollowers.set(head, { source: screenedSource, followers: active.batchItems.filter(member =>
                  member !== head && active.batchPersistedClientIds?.has(member.clientId)) });
              }
              active.persisting = false;
              active.persistingClientId = undefined;
              active.dispatchLifecycle = 'awaiting-dispatch-hooks';
            }
            if (firstAcceptance && this.isTurnGenerationCurrent(sessionId, active)) {
              this.notifyUserMessageQueryable(sessionId, item);
              this.maybePersistQueueSnapshot(sessionId);
            }
            const beforeRecoveryDispatch = this.pendingAutoResumeRecoveries.get(item.clientId)?.beforeDispatch;
            if (beforeRecoveryDispatch) await beforeRecoveryDispatch();
            if (item === head) await this.deps.beforeDispatchUserTurn?.(sessionId, item, signal ?? this.getInputAbortSignal(sessionId, active.generation));
            if (!this.isActiveTurnCurrent(sessionId, active)) {
              throw new Error(
                '[SEND_CANCELLED_BEFORE_DISPATCH] User turn was cancelled before vendor dispatch',
              );
            }
            if (firstAcceptance) {
              if (this.restoredQueueItems.has(item)) {
                await this.deps.onAcceptedQueuedMessage?.(sessionId, item, true);
              } else {
                await this.deps.onAcceptedQueuedMessage?.(sessionId, item);
              }
              acceptedClientIds?.add(item.clientId);
            }
            if (item.origin?.kind === 'scheduler') active.schedulerAccepted = true;
            if (!this.isActiveTurnCurrent(sessionId, active)) {
              throw new Error(
                '[SEND_CANCELLED_BEFORE_DISPATCH] User turn was cancelled before vendor dispatch',
              );
            }
            if (active.persisted && journalBatch) {
              for (const member of items) this.orcaBatchDispatch.set(member, 'unconfirmed');
              this.maybePersistQueueSnapshot(sessionId);
              await this.deps.awaitQueuePersistence!(sessionId);
              if (!this.isActiveTurnCurrent(sessionId, active)) throw new Error('[SEND_CANCELLED_BEFORE_DISPATCH]');
            }
            if (active.persisted) active.dispatchLifecycle = 'sending';
          },
          onPersistFailed: () => {
            this.notifyUserMessagePersistenceFailed(sessionId, item, {
              retainForRetry: true,
            });
          },
        });
      let attachedStartupRemainingMs = false;
      if (state.remoteStartupLease) {
        if (state.remoteStartupLease.clientId !== head.clientId) {
          this.cancelRemoteStartupLease(state);
        } else if (head.createOpts && typeof head.createOpts === 'object') {
          const remainingMs = Math.max(0, state.remoteStartupLease.deadlineAt - this.remoteStartupNow());
          attachStartupRecoveryRemainingMs(head.createOpts, remainingMs);
          attachedStartupRemainingMs = true;
        }
      }
      const clearAttachedStartupRemainingMs = (): void => {
        if (attachedStartupRemainingMs && head.createOpts) {
          clearStartupRecoveryRemainingMs(head.createOpts);
          attachedStartupRemainingMs = false;
        }
      };
      const acpRetryGeneration = this.localAcpRetryGenerations.get(head);
      this.localAcpRetryGenerations.delete(head);
      const safetyRebuildMeta = this.safetyRefusalRetryMeta.get(head);
      const opts = head.createOpts;
      const localCodexProviderId = opts?.agentKind === 'codex' && !opts.agentDeviceId && !opts.remoteHostId
        ? opts.providerId : null;
      const queueHeadAttemptToken = !head.autoResume && head.origin?.kind === 'scheduler'
        && isStartupTakeoverReason(head.autoResumeInfo?.reason)
        ? head.autoResumeInfo?.sessionTotal : undefined;
      const retryToken = head.autoResume ? head.autoResumeInfo?.sessionTotal : queueHeadAttemptToken;
      const retryRun = head.origin?.kind === 'scheduler' ? head.origin.runId : undefined;
      const codexReadRetries = [...this.codexAccountReadRetries.get(head)?.values() ?? []];
      const codexDepartureClock = readCodexSourceDepartureClock();
      const taskReceiptContinuation = isSessionAgentRequestReceipt(head, sessionId);
      const send = () => this.deps.sendToAgent(sessionId, wireUserMessage, head.createOpts, {
        ...(retryRun && retryToken !== undefined && this.deps.bindSchedulerRetryDispatch ? {
          onSchedulerRetryDispatching: turn => this.deps.bindSchedulerRetryDispatch?.(
            sessionId, retryRun, retryToken, head.clientId, head.autoResume === true, turn,
          ),
        } : {}),
        ...(acpRetryGeneration !== undefined ? { [LOCAL_ACP_STARTUP_RETRY_GENERATION]: acpRetryGeneration } : {}),
        ...(items.length === 1 && head.agentReferences?.some(reference => reference.kind === 'bot') ? {
          [QUEUED_MESSAGE_PROJECTION]: (hints) => {
            const projected = buildMakerUserMessage(head, referenceContextsByItem.get(head), hints);
            const agentFacingWireContent = this.restoredUnconfirmedBatch.has(head)
              ? appendNoteToMakerUserMessage(projected, orcaDuplicateNotice(head)) : projected;
            return { message: withQueueNotes(agentFacingWireContent), agentFacingWireContent };
          },
        } : {}),
        ...(this.acceptedHistoryReplays.has(head) ? { [ACCEPTED_ATTACHMENT_REPLAY]: true as const } : {}),
        ...(appMessageGuard || taskActionGuards.some(({ guard }) => guard) || orcaGuard ? { [MCP_APP_MESSAGE_GUARD]: async () => {
          try {
            await appMessageGuard?.();
          } catch (error) {
            appMessageGuardRejected = true;
            throw error;
          }
          for (const item of items) {
            try {
              await orcaGuard?.(sessionId, item);
            } catch (error) {
              if (isIpcError(error) && (error.code === 'PERMISSION_DENIED' || error.code === 'UNSUPPORTED_CAPABILITY')) {
                appMessageGuardRejected = true;
                revokedBatchItem = item;
              }
              throw error;
            }
          }
          if (active.persisted) return;
          for (const { item, guard } of taskActionGuards) {
            try {
              await guard?.();
            } catch (error) {
              if (logTaskActionRevocation(item, error, 'before-persistence')) {
                appMessageGuardRejected = true;
                revokedBatchItem = item;
              }
              throw error;
            }
          }
        } } : {}),
        ...(head.supersedesUserClientId ? { retryUserClientId: head.supersedesUserClientId } : {}),
        ...(this.manualUiInputs.has(head) && !head.autoResume ? { userInitiatedRecovery: true } : {}),
        ...(this.manualUiInputs.get(head) === 'device-link' ? { deviceLinkRecovery: true as const } : {}),
        ...(safetyRebuildMeta ? { cleanSafetyRebuild: safetyRebuildMeta } : {}),
        [TELEGRAM_QUESTION_ORIGIN]: telegramQuestionAnswerOrigin(head),
        [HOST_WAKE_ROUTE]: items.length === 1 ? hostWakeRouteOf(head) : undefined,
        [ASYNC_QUESTION_ANSWER]: head.clientId.startsWith('question-reply:') ? true : undefined,
        [AUTO_REVIEW_SOURCE_CONTENT]: items.map(queuedAutoReviewText).filter(Boolean).join('\n\n'),
        ...(head.directSessionRecovery ? {
          directSessionRecovery: head.directSessionRecovery,
          [AUTO_REVIEW_USER_INTENT]: '',
        } : {}),
        ...(verifiedOwnerRequestText(head.autoReviewUserText) !== undefined
          ? { [AUTO_REVIEW_USER_INTENT]: verifiedOwnerRequestText(head.autoReviewUserText) } : {}),
        ...(head.autoReviewUserText && typeof head.autoReviewUserText === 'object'
          && (head.autoReviewUserText.kind === 'delegated-continuation' || taskReceiptContinuation)
          ? {
              [AUTO_REVIEW_DELEGATED_CONTINUATION]: true as const,
              ...(head.autoReviewUserText.kind === 'delegated-continuation' && head.autoReviewUserText.interrupted === true
                ? { [AUTO_REVIEW_INTERRUPTED_CONTINUATION]: true as const }
                : {}),
            }
          : {}),
        messageUuid: active.messageUuid,
        userName: head.userName,
        ...(head.toolsDisabled === true ? { toolsDisabled: true } : {}),
        ...(head.feishuCardReply && head.text === head.persistedContent && !head.files?.length &&
          !head.sessionRefs?.length && !head.mentions?.length && !head.agentReferences?.length &&
          !head.contextFiles?.length && !head.mergedDeliveryClientIds?.length && { [FEISHU_CARD_REPLY]: head.feishuCardReply }),
        ...(head.feishuGuestScope && { feishuGuestScope: head.feishuGuestScope }),
        ...(head.peerInbox && { peerInbox: head.peerInbox }),
        ...(head.channelGuestInput && { channelGuestInput: head.channelGuestInput }),
        throwOnStartFailure: true,
        ...(this.reportsUnknownOutcome(items) ? { [REPORT_UNKNOWN_TURN_OUTCOME]: true as const } : {}),
        onVendorTurnReserved: (generation) =>
          this.captureReservedVendorGeneration(sessionId, active, generation),
        ...(reconnectRecovery ? { reconnectRecovery: {
          signal: reconnectRecovery.signal,
          ...(!existingReconnect ? { liveQuotaOnly: true as const } : {}),
          ...(reopenQuota ? {
            reopenQuota: true as const,
            setReopenQuotaOfferCaptured: captured => { active.reopenQuotaOfferCaptured = captured; },
          } : {}),
          ...(liveQuotaRecovery ? {
            liveQuota: liveQuotaRecovery,
            retryLiveQuota: <T>(rejection: SharedLiveQuotaRejection, signal: AbortSignal, retry: () => Promise<T>) =>
              this.runLiveQuotaRetry(sessionId, head.clientId, rejection, signal, retry),
          } : {}),
          ...(reconnectTarget ? {
            canCapture: (session: object) => session === reconnectTarget && reconnectTarget.hasReclaimedSharedRun(),
            onUndispatchedFailure: () => { sharedSessionReconnectUndispatched = true; },
          } : {}),
          schedulerRunSignal,
          wasStopped: () => active.stopped === true,
          isCurrent: () => !reconnectRecovery.signal.aborted && !schedulerRunSignal?.aborted
            && this.isActiveTurnCurrent(sessionId, active),
        } } : {}),
        onUndispatchedRetry: () => {
          if (!this.isActiveTurnCurrent(sessionId, active)) return;
          if (active.persisted) this.deps.onRetryUndispatchedUserTurn?.(sessionId, head);
          active.dispatchLifecycle = 'awaiting-dispatch-hooks';
          active.vendorTurnGeneration = null;
        },
        ...(head.autoResume && typeof head.autoResumeInfo?.sessionTotal === 'number'
          ? { turnAttemptToken: head.autoResumeInfo.sessionTotal }
          : {}),
        signal: this.getInputAbortSignal(sessionId, active.generation),
        expectedClearBoundaryMs: active.clearBoundaryMs,
        expectedInputGeneration: active.generation,
        ...(head.origin?.kind === 'scheduler' ? { origin: head.origin } : {}),
        ...(head.fromMobileClient ? { fromMobileClient: true } : {}),
        [DEVICE_INPUT_ORIGIN]: queuedDeviceInputOrigin(head),
        ...(head.uiLanguage ? { uiLanguage: head.uiLanguage } : {}),
        ...(head.classicalStyle ? { classicalStyle: head.classicalStyle } : {}),
        ...(head.fromDeviceLinkClient ? { fromDeviceLinkClient: true } : {}),
        ...(head.sourceDevice ? { sourceDevice: head.sourceDevice } : {}),
        persistUserMessage: persistRow(head),
        ...(items.length > 1 ? { [QUEUED_TURN_BATCH]: items.slice(1).map(persistRow), [QUEUED_TURN_BATCH_ATTEMPT]: batchAttempt } : {}),
      });
      const result = await withRemoteSendDiagnosticScope(sendDiagnostic, () =>
        runCodexAccountReadRetry(codexReadRetries, send));
      if (isSendDispatched(result)) this.codexSharedLinkErrorSessions.delete(state);
      const completeSilentHandoff = active.completeSilentHandoffOnAcceptance;
      delete active.completeSilentHandoffOnAcceptance;
      if (completeSilentHandoff && isSendDispatched(result) && !active.stopped &&
          this.states.get(sessionId) === state && state.generation === active.generation &&
          active.pendingTerminalEvent?.type !== 'error' && !this.boundObservedTerminalError(sessionId, active)) {
        completeSilentHandoff(items);
      }
      active.liveQuotaSendPending = false;
      clearAttachedStartupRemainingMs();
      const stoppedBeforePersist =
        !isSendDispatched(result) &&
        active.stoppedByUser === true &&
        !active.persisted &&
        !active.batchPersistedClientIds?.size &&
        !(active.stopPreservedQueue === true && isSchedulerOriginItem(head)) &&
        result.kind === 'session-dispatch' &&
        result.reason === 'cancelled-before-dispatch';
      if (
        this.discardOnStaleActiveTurn(sessionId, active, isSendDispatched(result), {
          cancelledBeforeDispatch: stoppedBeforePersist,
        })
      ) {
        if (isSendDispatched(result) && active.persisted && !active.stopped &&
            this.states.get(sessionId) === state && state.generation === active.generation) {
          await this.supersedeRetriedUserTurns(sessionId, items);
        }
        return;
      }
      const retryGuard = codexAccountReadRetryIdentities.get(result);
      if (retryGuard && !appMessageGuardRejected && !active.persisted && !active.persisting
        && !active.batchPersistedClientIds?.size && !queuedBatchDeliveryUncertain(batchAttempt, result)) {
        if (retryGuard === 'unverified') {
          for (const item of items) this.rememberUnverifiedCodexAccountReadRetry(item);
        } else {
          const departure = trackCodexSourceDeparture(sessionId, retryGuard.providerId, codexDepartureClock);
          for (const item of items) this.rememberCodexAccountReadRetry(item, {
            identity: retryGuard, ...(isDeviceInputSource(item) ? { departure } : {}),
          });
        }
      }
      active.persisting = false;
      active.persistingClientId = undefined;
      if (!isSendDispatched(result)) {
        if (!appMessageGuardRejected && queuedBatchDeliveryUncertain(batchAttempt, result)) {
          if (items.some((member) => this.isIsolatableUncertainItem(member))) {
            this.discardDeferredResumableCandidate(sessionId, active);
            await this.isolateUncertainPeerTurnFailure(sessionId, this.getState(sessionId), active, items, head, result);
            return;
          }
          if (items.length > 1 && !active.persisted) {
            this.discardDeferredResumableCandidate(sessionId, active);
            this.failClosedUncertainNonPeerBatch(sessionId, this.getState(sessionId), active, items, head, result);
            return;
          }
        }
        if (items.length > 1 && !appMessageGuardRejected && !stoppedBeforePersist) {
          if (!state.orcaReportsStopped && (isSessionRunningSendFailure(result) || isCredentialSwitchBusySendFailure(result))) {
            for (const item of items) if (item.orcaReportDelivery) delete item.orcaReportDelivery.recoveryBlocked;
          }
          this.splitBatchBeforeDispatch(sessionId, state, active, head);
        }
        if (appMessageGuardRejected) {
          if (revokedBatchItem && this.requeueAfterRevokedMember(sessionId, state, active, revokedBatchItem)) return;
          this.discardRevokedAppInput(sessionId, active, revokedBatchItem ?? head);
          return;
        }
        const rewound = await this.rewindSchedulerPreparationFailure(sessionId, active, head, result);
        if (this.discardOnStaleActiveTurn(sessionId, active, false, { cancelledBeforeDispatch: stoppedBeforePersist })) return;
        this.handleSendNotDispatched(
          sessionId, active, head, result, rewound, schedulerRunSignal?.aborted,
          routeAtSend === state.queuedRoute, localCodexProviderId, sendDiagnostic.rejection,
        );
        return;
      }
      for (const item of items) {
        if (item.replayOf) delete item.replayOf.pendingDispatch;
        if (item.orcaPeerDelivery?.reclaimedUnconsumedSteer) {
          delete item.orcaPeerDelivery.reclaimedUnconsumedSteer;
          delete item.orcaPeerDelivery.reclaimedSteerUuid;
        }
        this.codexAccountReadRetries.delete(item);
        this.unverifiedCodexAccountReadRetries.delete(item);
        this.failedQueueHeads.delete(item);
        this.orcaBatchDispatch.delete(item);
        this.safetyRefusalRetryMeta.delete(item);
      }
      this.markActiveTurnDispatched(sessionId, active);
      if (journalBatch) this.maybePersistQueueSnapshot(sessionId);
      const dispatchedState = this.getState(sessionId);
      this.clearCredentialSwitchWait(dispatchedState);
      this.cancelRemoteStartupLease(dispatchedState);
      for (const item of items) {
        try {
          await this.deps.onDispatchedUserTurn?.(sessionId, item, preVendorDispatchAt,
            ...(item === head && queueHeadAttemptToken !== undefined ? [queueHeadAttemptToken] : []));
        } catch (err) {
          log.warn('onDispatchedUserTurn failed', {
            sessionId,
            clientId: item.clientId,
            error: errorMessage(err),
          });
        }
      }
      this.commitAutoResumeDispatch(sessionId, head);
      await this.supersedeRetriedUserTurns(sessionId, items);
      if (this.discardOnStaleActiveTurn(sessionId, active)) return;
      if (active.pendingTerminalEvent) {
        this.settlePendingTerminalEventAfterPersist(sessionId, active);
        return;
      }
      this.emit(sessionId);
      if (dispatchedState.pendingQueue.length > 0) {
        this.scheduleExternalTurnRetryIfNeeded(sessionId, dispatchedState, 'turn-dispatched');
      }
    } catch (err) {
      active.liveQuotaSendPending = false;
      if (head.createOpts && typeof head.createOpts === 'object') {
        clearStartupRecoveryRemainingMs(head.createOpts);
      }
      const caughtState = this.states.get(sessionId);
      if (caughtState?.remoteStartupLease?.clientId === head.clientId) {
        this.cancelRemoteStartupLease(caughtState, { clearProjection: true });
      }
      active.sendRejected = true;
      if (active.outcomeUnknown) {
        await this.supersedeRetriedUserTurns(sessionId, items);
        return;
      }
      if (this.discardOnStaleActiveTurn(sessionId, active)) return;
      const deliveryUncertain = queuedBatchDeliveryUncertain(batchAttempt, err);
      if (items.length > 1 && !deliveryUncertain && !appMessageGuardRejected) {
        if (!state.orcaReportsStopped && isSessionRunningError(err)) {
          for (const item of items) if (item.orcaReportDelivery) delete item.orcaReportDelivery.recoveryBlocked;
        }
        this.splitBatchBeforeDispatch(sessionId, state, active, head);
      }
      if (appMessageGuardRejected) {
        if (revokedBatchItem && this.requeueAfterRevokedMember(sessionId, state, active, revokedBatchItem)) return;
        this.discardRevokedAppInput(sessionId, active, revokedBatchItem ?? head);
        return;
      }
      this.discardDeferredResumableCandidate(sessionId, active);
      const latest = this.getState(sessionId);
      const reconnectSignal = active.reconnectRecovery?.signal;
      if (reconnectSignal?.aborted && err === reconnectSignal.reason) {
        latest.activeTurn = null;
        this.notifyUndispatchedUserTurn(sessionId, head, 'cancelled');
        this.emit(sessionId);
        this.scheduleDrain(sessionId, 'shared-reconnect-superseded');
        this.deps.onQueueEmptied?.(sessionId);
        return;
      }
      if (this.requeuePreservedAutoResumeIfAttemptCurrent(sessionId, latest, active, err)) {
        return;
      }
      if (deliveryUncertain) {
        if (items.some((member) => this.isIsolatableUncertainItem(member))) {
          await this.isolateUncertainPeerTurnFailure(sessionId, latest, active, items, head, err);
          return;
        }
        if (items.length > 1 && !active.persisted) {
          this.failClosedUncertainNonPeerBatch(sessionId, latest, active, items, head, err);
          return;
        }
      }
      if (!active.persisted) {
        const moveBlock = !deliveryUncertain && !head.autoResume && taskMoveBlockFromRejection(errorMessage(err));
        if (head.origin?.kind === 'scheduler' && (err instanceof SchedulerQueuedPreparationError || moveBlock)) {
          latest.activeTurn = null;
          this.clearCredentialSwitchWait(latest);
          this.notifyRejectedUserTurn(sessionId, head);
          if (moveBlock) this.notifyPersistedSendRejected(sessionId, moveBlock.message, head);
          this.discardQueuedMessage(sessionId, head);
          this.emit(sessionId);
          this.scheduleDrain(sessionId, 'scheduler-preparation-failed');
          this.deps.onQueueEmptied?.(sessionId);
          return;
        }
        if (isSessionRunningError(err)) {
          this.deferQueueHeadAfterSessionRunning(
            sessionId,
            active,
            head,
            reason,
            errorMessage(err),
          );
          return;
        }
        if (head.autoResume) {
          if (this.requeuePreservedAutoResumeIfAttemptCurrent(sessionId, latest, active, err)) {
            return;
          }
          latest.activeTurn = null;
          const message = errorMessage(err);
          if (deliveryUncertain || isTurnDispatchUnconfirmedError(err)) this.forgetUndeliveredRecovery(head);
          this.failAutoResumeBeforeDispatch(sessionId, head, { message, code: parseAgentErrorCode(message)?.code });
          this.emit(sessionId);
          this.deps.onQueueEmptied?.(sessionId);
          return;
        }
        if (err instanceof BotRouteWaitingForIdleError && !isAutomaticInputOriginKind(head.origin?.kind)) {
          latest.activeTurn = null;
          this.restoreBatchRows(latest, [head], active.queueOrderAtPickup);
          this.clearCredentialSwitchWait(latest);
          this.botRouteIdleWaits.set(head, err.isIdle);
          this.emit(sessionId);
          this.onBotRouteIdleBoundary(sessionId);
          return;
        }
        if (err instanceof BotCapabilityRefreshDeferredError && !isAutomaticInputOriginKind(head.origin?.kind)) {
          latest.activeTurn = null;
          this.restoreBatchRows(latest, [head], active.queueOrderAtPickup);
          this.clearCredentialSwitchWait(latest);
          this.deferQueueHeadForBotCapabilityRefresh(sessionId, latest, head, refreshVersion);
          this.emit(sessionId);
          return;
        }
        if (isDbTransportFailure(err) && !deliveryUncertain && !active.persisting
          && !latest.queueAbortPending && active.stoppedByUser !== true) {
          this.deferQueueHeadForDatabase(sessionId, latest, active, head, err);
          return;
        }
        latest.activeTurn = null;
        this.restoreBatchRows(latest, [head], active.queueOrderAtPickup);
        this.clearCredentialSwitchWait(latest);
        const stopRequested = latest.queueAbortPending || active.stoppedByUser === true;
        const displacedHead = active.skippedDeferredReport && !deliveryUncertain && !stopRequested
          ? this.drainQueueHead(sessionId, latest)
          : undefined;
        if (displacedHead && displacedHead !== head) {
          latest.error = null;
          clearErrorProjectionSignals(latest);
          latest.stickyError = null;
          latest.recovery = null;
          this.emit(sessionId);
          this.scheduleDrain(sessionId, 'queue-head-displaced');
          return;
        }
        latest.error = errorMessage(err);
        clearErrorProjectionSignals(latest);
        latest.stickyError = null;
        latest.recovery = { kind: 'queue-head', clientId: head.clientId };
        if (!deliveryUncertain) {
          this.undispatchedQueueHeadRecoveries.add(latest.recovery);
        } else {
          this.deliveryUncertainRecoveries.add(latest.recovery);
          if (isOrcaPeerDeliveryItem(head)) {
            head.orcaPeerDelivery = {
              ...(head.orcaPeerDelivery ?? {}),
              peerRole: 'peer',
              deliveryState: 'uncertain',
            };
          }
        }
        if (err instanceof RemoteAccountReadUnavailable && this.manualUiInputs.has(head) && !isAutomaticOriginItem(head)
          && !head.sourcePlugin && !head.botTaskCoordination) {
          if (this.drainRowAtFront(sessionId, latest, head.clientId) !== head) {
            latest.error = null;
            latest.recovery = null;
            this.emit(sessionId);
            this.scheduleDrain(sessionId, 'account-wait-head-moved');
            return;
          }
          const recovery = latest.recovery;
          this.queueHeadWaits.set(recovery, err.deviceId);
          latest.error = null;
          if (!this.remoteAccountFallbackUsed.has(head)) {
            this.remoteAccountFallbackUsed.add(head);
            const timer = setTimeout(() => this.resumeQueueHeadWait(sessionId, recovery), 10_000);
            timer.unref?.();
          }
          this.emit(sessionId);
          return;
        }
        observeSendDiagnostic(() => { this.failedQueueHeads.add(head); });
        this.recordPreAcceptFailure(head, active, err);
        log.warn('pre-accept send failed; restored queue head', {
          sessionId,
          clientId: head.clientId,
          reason,
          error: latest.error,
        });
        if (err instanceof ProviderGroupUsageLimitError) {
          const usageSignals = {
            usageLimit: true,
            providerGroupUsageLimit: err.limit,
            ...(err.limit.resetAtMs === null ? {} : { usageResetAt: err.limit.resetAtMs }),
          };
          const startupSignals = { ...usageSignals, reason: 'LAZY_CREATE_FAILED' };
          const takeover = !stopRequested && !latest.autoResumePending
            && this.isResumableTurnErrorCandidate(sessionId, latest.error ?? undefined, startupSignals, head)
            ? this.notifyResumableTurnError(sessionId, head, latest.error ?? undefined, startupSignals, false)
            : null;
          if (takeover) {
            latest.autoResumePending = takeover;
            latest.autoResumeAttemptToken = takeover.sessionTotal;
          } else {
            this.notifyRejectedUserTurn(sessionId, head);
            if (!stopRequested) {
              this.notifyUsageLimitedTurnError(sessionId, head, latest.error ?? undefined, usageSignals);
            }
          }
        } else if (err instanceof ProviderGroupMemberBlockedError) {
          const startupSignals = {
            reason: BOT_SUBSCRIPTION_STARTUP_ADMISSION_REASON,
            providerGroupMemberBlocked: err.reason,
          };
          const takeover = !stopRequested && !latest.autoResumePending
            && this.isResumableTurnErrorCandidate(sessionId, latest.error ?? undefined, startupSignals, head)
            ? this.notifyResumableTurnError(sessionId, head, latest.error ?? undefined, startupSignals, false)
            : null;
          if (takeover) {
            latest.autoResumePending = takeover;
            latest.autoResumeAttemptToken = takeover.sessionTotal;
          } else {
            this.notifyRejectedUserTurn(sessionId, head);
          }
        } else if (
          !stopRequested &&
          !latest.autoResumePending &&
          !deliveryUncertain &&
          !isTurnDispatchUnconfirmedError(err) &&
          !head.orcaReportDelivery
        ) {
          const startupSignals = { reason: 'LAZY_CREATE_FAILED' };
          const takeover = this.isResumableTurnErrorCandidate(sessionId, latest.error ?? undefined, startupSignals, head)
            ? this.notifyResumableTurnError(sessionId, head, latest.error ?? undefined, startupSignals, false)
            : null;
          if (takeover) {
            latest.autoResumePending = takeover;
            latest.autoResumeAttemptToken = takeover.sessionTotal;
          } else {
            this.notifyRejectedUserTurn(sessionId, head);
          }
        } else {
          this.notifyRejectedUserTurn(sessionId, head);
        }
        if (!active.stoppedByUser) this.recoverOrcaReportPreparation(sessionId, latest, head, err);
        this.emit(sessionId);
        const uncertainPeerHead =
          deliveryUncertain
          && items.some((member) => isOrcaPeerDeliveryItem(member) || resolveOrcaPeerHostNoticeClientId(member) !== null);
        if (
          !uncertainPeerHead &&
          !stopRequested &&
          !latest.autoResumePending &&
          !isUsageLimitCandidateCurrent(latest) &&
          !isNetworkRecoveryCandidateCurrent(latest)
        ) {
          const parsedCode = parseAgentErrorCode(latest.error ?? '')?.code;
          this.notifyNetworkRecoverableError(
            sessionId,
            head,
            latest.error ?? undefined,
            parsedCode ? { code: parsedCode, reason: parsedCode } : undefined,
            true,
          );
        }
        if (!stopRequested) {
          this.notifyUndispatchedInputFailure(sessionId, head, latest, 'queue-head');
        }
        if (!deliveryUncertain) {
          for (const member of items) {
            if (isOrcaPeerDeliveryItem(member)) {
              void Promise.resolve(this.deps.onPeerDeliveryNotHandedOff?.(sessionId, member)).catch(() => undefined);
            }
          }
        } else {
          for (const member of items) {
            if (isOrcaPeerDeliveryItem(member) || resolveOrcaPeerHostNoticeClientId(member) !== null) {
              await Promise.resolve(this.deps.onPeerDeliveryUncertain?.(sessionId, member)).catch(() => undefined);
            }
          }
        }
        return;
      }
      if (head.autoResume) {
        this.settlePersistedAutoResumeSendFailure(sessionId, latest, head, err);
        return;
      }
      const rewound = await this.rewindSchedulerPreparationFailure(sessionId, active, head, err);
      if (this.discardOnStaleActiveTurn(sessionId, active)) return;
      const stopRequested = latest.queueAbortPending || active.stoppedByUser === true;
      if (!rewound && !sharedSessionReconnectUndispatched && !stopRequested && head.supersedesUserClientId) {
        await this.supersedeRetriedUserTurns(sessionId, active.batchItems ?? [head]);
        if (this.discardOnStaleActiveTurn(sessionId, active)) return;
      }
      latest.error = rewound ? null : errorMessage(err);
      clearErrorProjectionSignals(latest);
      latest.stickyError = null;
      const schedulerOrigin = this.setActiveTurnRecovery(
        latest,
        sharedSessionReconnectUndispatched ? null : head,
        { persistedFailure: !rewound, ...(!deliveryUncertain ? { undispatched: true } : {}) },
      ) === 'dropped-scheduler';
      if (deliveryUncertain && latest.recovery) {
        this.deliveryUncertainRecoveries.add(latest.recovery);
      }
      const outcomeUnknown = isTurnOutcomeUnknownError(err);
      if (outcomeUnknown) this.holdUnknownOutcome(latest, head, active);
      latest.activeTurn = null;
      const recovering = !rewound && (
        this.recoverPersistedSchedulerPreparation(sessionId, latest, active, head, errorMessage(err), err)
        || this.recoverPersistedUndispatchedStartupFailure(
          sessionId,
          latest,
          head,
          errorMessage(err),
          err,
          stopRequested || deliveryUncertain,
        )
      );
      const undelivered = !rewound && !stopRequested && !deliveryUncertain && items.length === 1
        && latest.recovery?.kind === 'active-turn' && isUndeliveredSend(err);
      if (undelivered && latest.recovery) this.undeliveredActiveTurnRecoveries.add(latest.recovery);
      const switchingProvider = undelivered && !recovering
        && this.holdUndeliveredForProviderGroup(sessionId, latest, head, errorMessage(err));
      for (const item of items) {
        this.notifyRejectedUserTurn(sessionId, item);
        this.notifyUndispatchedUserTurn(sessionId, item, 'failed', errorMessage(err));
      }
      if (!rewound) {
        this.persistTerminalSendError(sessionId, errorMessage(err), recovering ? latest.autoResumeAttemptToken ?? undefined : undefined);
        this.notifyPersistedSendRejected(sessionId, errorMessage(err), head, recovering || switchingProvider);
      }
      this.emit(sessionId);
      const uncertainPeerTurn =
        deliveryUncertain
        && items.some((member) => isOrcaPeerDeliveryItem(member) || resolveOrcaPeerHostNoticeClientId(member) !== null);
      if (switchingProvider) {
        this.notifyUsageLimitedTurnError(sessionId, head, errorMessage(err), { waitForSharedProvider: true });
      }
      if (
        !uncertainPeerTurn &&
        !outcomeUnknown &&
        !rewound &&
        !recovering &&
        !switchingProvider &&
        !stopRequested &&
        !latest.autoResumePending &&
        !isUsageLimitCandidateCurrent(latest) &&
        !isNetworkRecoveryCandidateCurrent(latest) &&
        latest.recovery?.kind === 'active-turn'
      ) {
        const parsedCode = parseAgentErrorCode(latest.error ?? '')?.code;
        this.notifyNetworkRecoverableError(
          sessionId,
          head,
          latest.error ?? undefined,
          parsedCode ? { code: parsedCode, reason: parsedCode } : undefined,
          false,
        );
      }
      if (!rewound && !recovering && !switchingProvider && !stopRequested) {
        this.notifyUndispatchedInputFailure(sessionId, head, latest, 'active-turn');
      }
      if (uncertainPeerTurn) {
        for (const member of items) {
          if (isOrcaPeerDeliveryItem(member) || resolveOrcaPeerHostNoticeClientId(member) !== null) {
            await Promise.resolve(this.deps.onPeerDeliveryUncertain?.(sessionId, member)).catch(() => undefined);
          }
        }
      }
      if (sharedSessionReconnectUndispatched) this.scheduleDrain(sessionId, 'shared-reconnect-undispatched');
      else if (schedulerOrigin && !recovering) this.scheduleDrain(sessionId, 'scheduler-prompt-cancelled');
      this.deps.onQueueEmptied?.(sessionId);
    } finally {
      active.liveQuotaSendPending = false;
      liveQuotaRecovery?.recovery.dispose();
      if (state.startupDispatch?.phase === 'released' && state.startupDispatch.clientId === drainHead.clientId) {
        delete state.startupDispatch;
        this.maybePersistQueueSnapshot(sessionId);
      }
      if (!active.persisted && !head.autoResume) delete head.autoResumeInfo;
    }
  }

  private async supersedeRetriedUserTurns(sessionId: string, items: readonly AgentInputQueuedMessage[]): Promise<void> {
    for (const item of items) {
      if (!item.supersedesUserClientId) continue;
      const supersededUserClientId = item.supersedesUserClientId;
      try {
        await this.deps.supersedeRetriedUserTurn?.(sessionId, {
          supersededUserClientId,
          retryUserClientId: item.clientId,
        });
      } catch (err) {
        log.warn('supersedeRetriedUserTurn failed', {
          sessionId,
          supersededUserClientId,
          retryUserClientId: item.clientId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  private discardRevokedAppInput(
    sessionId: string,
    active: ActiveTurn,
    item: AgentInputQueuedMessage,
  ): void {
    const state = this.getState(sessionId);
    this.discardDeferredResumableCandidate(sessionId, active);
    state.activeTurn = null;
    this.clearCredentialSwitchWait(state);
    if (state.remoteStartupLease?.clientId === item.clientId) {
      this.cancelRemoteStartupLease(state, { clearProjection: true });
    }
    this.notifyRejectedUserTurn(sessionId, item);
    if (active.persisted) {
      this.notifyUndispatchedUserTurn(sessionId, item, 'failed');
    } else {
      this.discardQueuedMessage(sessionId, item);
      if (isOrcaPeerDeliveryItem(item)) {
        void Promise.resolve(this.deps.onPeerDeliveryNotHandedOff?.(sessionId, item)).catch(() => undefined);
      }
    }
    this.emit(sessionId);
    this.scheduleDrain(sessionId, 'mcp-app-grant-revoked');
    this.deps.onQueueEmptied?.(sessionId);
  }

  private async rewindSchedulerPreparationFailure(
    sessionId: string,
    active: ActiveTurn,
    item: AgentInputQueuedMessage,
    outcome: unknown,
  ): Promise<boolean> {
    if (!active.persisted || !isSchedulerManagedInput(item)
      || !this.deps.rewindPersistedUserMessageAfterClear
      || isTurnDispatchUnconfirmedError(outcome)) return false;
    const failure = outcome as { kind?: string; reason?: string; code?: string; message?: string } | null;
    const cancelled = failure?.kind === 'session-dispatch'
      && failure.reason === 'cancelled-before-dispatch';
    const message = failure?.message ?? errorMessage(outcome);
    const preparationRejected = cancelled
      || message.startsWith('[SEND_CANCELLED_BEFORE_DISPATCH]')
      || (message.includes('Scheduled task modes changed before vendor dispatch')
        && (failure?.code === 'PRECONDITION_FAILED' || message.includes('[PRECONDITION_FAILED]')));
    if (!preparationRejected) return false;
    try {
      await this.deps.rewindPersistedUserMessageAfterClear(sessionId, item.clientId, { discard: true });
      return true;
    } catch (err) {
      log.warn('scheduled preparation rollback failed; retaining failure presentation', {
        sessionId, clientId: item.clientId, error: errorMessage(err),
      });
      return false;
    }
  }

  private recoverOrcaReportPreparation(
    sessionId: string, state: SessionInputState, item: AgentInputQueuedMessage, failure: unknown,
  ): void {
    if (!item.orcaReportDelivery) return;
    item.orcaReportDelivery.recoveryBlocked = true;
    if (isTurnDispatchUnconfirmedError(failure)) return;
    const takeover = this.notifyResumableTurnError(sessionId, item, state.error ?? undefined,
      { reason: 'orca-report-preparation' }, false);
    if (takeover) {
      delete item.orcaReportDelivery.recoveryBlocked;
      state.autoResumePending = takeover;
      state.autoResumeAttemptToken = takeover.sessionTotal;
    }
  }

  private failClosedUncertainNonPeerBatch(
    sessionId: string,
    latest: SessionInputState,
    active: ActiveTurn,
    items: readonly AgentInputQueuedMessage[],
    head: AgentInputQueuedMessage,
    errOrResult: unknown,
  ): void {
    const errMsg = errOrResult instanceof Error
      ? errorMessage(errOrResult)
      : (errOrResult && typeof errOrResult === 'object' && 'kind' in errOrResult
          ? sendFailureMessage(errOrResult as AgentInputSendFailure)
          : errorMessage(errOrResult));
    this.recordPreAcceptFailure(head, active, errOrResult);
    for (const member of items) {
      this.notifyRejectedUserTurn(sessionId, member);
      this.noteFailedQueueHeadRemoval(member, 'discarded');
    }
    this.clearCredentialSwitchWait(latest);
    latest.activeTurn = null;
    latest.error = errMsg;
    clearErrorProjectionSignals(latest);
    latest.stickyError = null;
    latest.recovery = null;
    this.emit(sessionId);
  }

  private async isolateUncertainPeerTurnFailure(
    sessionId: string,
    latest: SessionInputState,
    active: ActiveTurn,
    items: readonly AgentInputQueuedMessage[],
    head: AgentInputQueuedMessage,
    errOrResult: unknown,
  ): Promise<void> {
    const errMsg = errOrResult instanceof Error
      ? errorMessage(errOrResult)
      : (errOrResult && typeof errOrResult === 'object' && 'kind' in errOrResult
          ? sendFailureMessage(errOrResult as AgentInputSendFailure)
          : errorMessage(errOrResult));
    const stopRequested = latest.queueAbortPending || active.stoppedByUser === true;
    const isolatedItems: AgentInputQueuedMessage[] = [];
    if (!active.persisted) {
      this.recordPreAcceptFailure(head, active, errOrResult);
      for (const member of items) {
        this.notifyRejectedUserTurn(sessionId, member);
        if (isOrcaPeerDeliveryItem(member)) {
          member.orcaPeerDelivery = {
            ...(member.orcaPeerDelivery ?? {}),
            peerRole: 'peer',
            deliveryState: 'uncertain',
          };
          this.collectIsolatableUncertainClientIds(member, latest.isolatedUncertainPeerClientIds);
          isolatedItems.push(member);
        } else if (this.isIsolatableUncertainItem(member)) {
          member.deliveryUncertain = true;
          this.collectIsolatableUncertainClientIds(member, latest.isolatedUncertainPeerClientIds);
          isolatedItems.push(member);
        } else {
          this.noteFailedQueueHeadRemoval(member, 'discarded');
        }
      }
      if (isolatedItems.length > 0) {
        this.restoreBatchRows(latest, isolatedItems, active.queueOrderAtPickup);
      }
      this.clearCredentialSwitchWait(latest);
      latest.activeTurn = null;
      latest.error = errMsg;
      clearErrorProjectionSignals(latest);
      latest.stickyError = null;
      latest.recovery = null;
    } else {
      for (const member of items) {
        if (this.isIsolatableUncertainItem(member)) {
          this.collectIsolatableUncertainClientIds(member, latest.isolatedUncertainPeerClientIds);
          isolatedItems.push(member);
        }
        this.notifyRejectedUserTurn(sessionId, member);
        this.notifyUndispatchedUserTurn(sessionId, member, 'failed', errMsg);
      }
      this.clearCredentialSwitchWait(latest);
      latest.activeTurn = null;
      latest.error = errMsg;
      clearErrorProjectionSignals(latest);
      latest.stickyError = null;
      latest.recovery = null;
      this.persistTerminalSendError(sessionId, errMsg);
      this.notifyPersistedSendRejected(sessionId, errMsg, head, false);
    }
    this.emit(sessionId);
    for (const member of isolatedItems) {
      await Promise.resolve(this.deps.onPeerDeliveryUncertain?.(sessionId, member)).catch(() => undefined);
    }
    const afterNotify = this.states.get(sessionId);
    if (
      afterNotify === latest
      && afterNotify.generation === active.generation
      && !stopRequested
      && !afterNotify.queueAbortPending
    ) {
      this.scheduleDrain(sessionId, 'peer-delivery-uncertain-isolated');
      this.scheduleExternalTurnRetryIfNeeded(sessionId, afterNotify, 'peer-delivery-uncertain-isolated');
    }
  }

  private handleSendNotDispatched(
    sessionId: string,
    active: ActiveTurn,
    item: AgentInputQueuedMessage,
    result: AgentInputSendFailure,
    rewoundScheduler = false,
    schedulerRunCancelled = false,
    routeUnchanged = false,
    localCodexProviderId?: string | null,
    remoteRejection?: RemoteSendFailure,
  ): void {
    if (!this.isActiveTurnCurrent(sessionId, active)) return;
    this.discardDeferredResumableCandidate(sessionId, active);
    const latest = this.getState(sessionId);
    if (result.kind === 'host-send' && result.code === 'PLUGIN_TURN_SKIPPED') {
      latest.activeTurn = null;
      if (latest.remoteStartupLease?.clientId === item.clientId) {
        this.cancelRemoteStartupLease(latest, { clearProjection: true });
      }
      this.notifyRejectedUserTurn(sessionId, item);
      if (active.persisted) this.notifyUndispatchedUserTurn(sessionId, item, 'cancelled');
      else this.discardQueuedMessage(sessionId, item);
      this.emit(sessionId);
      this.scheduleDrain(sessionId, 'runtime-plugin-skipped');
      this.deps.onQueueEmptied?.(sessionId);
      return;
    }
    const startupRevocation = result.kind === 'host-send' ? result[HOST_STARTUP_ERROR_REASON] : undefined;
    if (result.kind === 'host-send' && startupRevocation) {
      const originalRecovery = this.byokManualRetryRecoveries.get(item);
      this.byokManualRetryRecoveries.delete(item);
      latest.activeTurn = null;
      this.clearCredentialSwitchWait(latest);
      if (latest.remoteStartupLease?.clientId === item.clientId) {
        this.cancelRemoteStartupLease(latest, { clearProjection: true });
      }
      if (item.autoResume) {
        this.discardAutoResumeBeforeDispatch(sessionId, item);
      } else if (!active.persisted) {
        latest.pendingQueue = latest.pendingQueue.filter(q => q.clientId !== item.clientId);
        this.removePendingCompactWaitClientId(latest, item.clientId);
        if (canKeepUnsentInput(item)) {
          this.keepUnsentInput(sessionId, latest, {
            generation: crypto.randomUUID(), item,
            ...(routeUnchanged && startupRevocation === ACP_BYOK_PLUGIN_BINDING_REMOVED_REASON
              ? { byokBindingRemoved: true as const } : {}),
          });
          recordUnsentInputDiagnostic('retain', 'startup_revoked');
        } else {
          this.discardQueuedMessage(sessionId, item);
          this.discardReplayFollowers(sessionId, item);
        }
      }
      this.notifyRejectedUserTurn(sessionId, item);
      latest.error = result.message;
      latest.stickyError = null;
      clearErrorProjectionSignals(latest);
      setErrorProjectionSignals(latest, { reason: startupRevocation });
      if (active.persisted) {
        this.notifyUndispatchedUserTurn(sessionId, item, 'failed', result.message);
        this.persistTerminalSendError(sessionId, result.message);
        this.notifyPersistedSendRejected(sessionId, result.message, item);
      }
      latest.recovery = originalRecovery ? { ...originalRecovery } : null;
      this.emit(sessionId);
      this.deps.onQueueEmptied?.(sessionId);
      return;
    }
    if (this.requeuePreservedAutoResumeIfAttemptCurrent(sessionId, latest, active, result)) {
      return;
    }
    const message = sendFailureMessage(result);
    const startupActionRequired = result.kind === 'host-send' && result.actionRequired
      ? { reason: ACP_ACTION_REQUIRED_REASON, actionRequired: result.actionRequired }
      : undefined;
    const logFields = sendFailureLogFields(result);
    const noAutomaticReplay = result.kind === 'host-send' && (result.startupAdmission === 'no-automatic-replay'
      || (this.hasCodexAccountReadRetry(item) && parseAgentErrorCode(result.message)?.code === 'SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED'));

    if (!active.persisted) {
      if (isSessionRunningSendFailure(result)) {
        if (latest.remoteStartupLease?.clientId === item.clientId) this.cancelRemoteStartupLease(latest, { clearProjection: true });
        this.deferQueueHeadAfterSessionRunning(sessionId, active, item, 'not-dispatched', message);
        return;
      }
      if (isCredentialSwitchBusySendFailure(result)) {
        if (latest.remoteStartupLease?.clientId === item.clientId) this.cancelRemoteStartupLease(latest, { clearProjection: true });
        this.deferQueueHeadForCredentialSwitch(sessionId, active, item, result);
        return;
      }
      if (item.autoResume) {
        if (this.requeuePreservedAutoResumeIfAttemptCurrent(sessionId, latest, active, result)) {
          return;
        }
        latest.activeTurn = null;
        const failureCode =
          parseAgentErrorCode(result.message)?.code ??
          (result.kind === 'host-send' ? result.code : undefined);
        const failureReason = result.kind === 'host-send' ? result.code : result.reason;
        this.failAutoResumeBeforeDispatch(sessionId, item, noAutomaticReplay ? undefined : { message, code: failureCode, reason: failureReason });
        this.emit(sessionId);
        this.deps.onQueueEmptied?.(sessionId);
        return;
      }
      if (
        active.stoppedByUser === true &&
        !active.persisting &&
        !active.batchPersistedClientIds?.size &&
        !(active.stopPreservedQueue === true && isSchedulerOriginItem(item)) &&
        result.kind === 'session-dispatch' &&
        result.reason === 'cancelled-before-dispatch'
      ) {
        if (!active.stopFailed) {
          this.deps.onStoppedTurnRelease?.(sessionId);
          const instanceId = active.dispatchedInstanceId
            ?? readSessionInstanceId(this.deps.getTurnSessionIdentity?.(sessionId));
          if (active.vendorTurnGeneration !== null && instanceId) {
            latest.settledStop = { instanceId, generation: active.vendorTurnGeneration };
          }
        }
        latest.activeTurn = null;
        this.clearCredentialSwitchWait(latest);
        if (latest.remoteStartupLease?.clientId === item.clientId) {
          this.cancelRemoteStartupLease(latest, { clearProjection: true });
        }
        if (latest.queueAbortPending && latest.abortBoundaryToken === null) {
          latest.queueAbortPending = false;
        }
        this.settleUnpersistedStoppedActiveTurn(sessionId, latest, active, item);
        this.emit(sessionId);
        if (latest.abortBoundaryToken === null) {
          this.scheduleDrain(sessionId, 'stopped-unpersisted-cancelled');
        }
        this.deps.onQueueEmptied?.(sessionId);
        return;
      }
      const modelNotFound = result.kind === 'host-send' && result.startupAdmission === 'model-not-found';
      const blockWakeReplay = active.skippedDeferredReport && result.kind === 'host-send' && result.startupReplayScope === 'none';
      const blockStartupRecovery = noAutomaticReplay
        || (modelNotFound && (!isAutomaticOriginItem(item) || (item.origin?.kind === 'scheduler'
          && !this.deps.scheduledModelFallbackAllowed?.(sessionId, item))));
      latest.activeTurn = null;
      if (!latest.pendingQueue.some((q) => q.clientId === item.clientId)) {
        const pinForRetry = active.skippedDeferredReport && blockStartupRecovery;
        this.restoreBatchRows(latest, [item], pinForRetry ? undefined : active.queueOrderAtPickup);
      }
      this.clearCredentialSwitchWait(latest);
      const stopRequested = latest.queueAbortPending || active.stoppedByUser === true;
      const displacedHead = active.skippedDeferredReport && !blockStartupRecovery && !stopRequested
        ? this.drainQueueHead(sessionId, latest)
        : undefined;
      if (displacedHead && displacedHead !== item && blockWakeReplay) {
        this.movePreparedItemToQueueFront(latest, item);
      } else if (displacedHead && displacedHead !== item) {
        if (latest.remoteStartupLease?.clientId === item.clientId) {
          this.cancelRemoteStartupLease(latest, { clearProjection: true });
        }
        latest.error = null;
        clearErrorProjectionSignals(latest);
        latest.stickyError = null;
        latest.recovery = null;
        this.emit(sessionId);
        this.scheduleDrain(sessionId, 'queue-head-displaced');
        return;
      }
      latest.error = message;
      clearErrorProjectionSignals(latest);
      if (startupActionRequired) setErrorProjectionSignals(latest, startupActionRequired);
      latest.stickyError = null;
      latest.recovery = {
        kind: 'queue-head',
        clientId: item.clientId,
        ...(localCodexProviderId && message === 'LAZY_CREATE_FAILED: codex not authenticated: no_oauth'
          ? { failedLocalCodexProviderId: localCodexProviderId } : {}),
        ...(result.kind === 'host-send' && result.code === 'WORKDIR_MISSING'
          ? { workdirFailureId: crypto.randomUUID() }
          : {}),
      };
      this.undispatchedQueueHeadRecoveries.add(latest.recovery);
      if (blockWakeReplay) this.wakeReplayBlockedRecoveries.add(latest.recovery);
      const retryGeneration = result.kind === 'host-send' ? result[LOCAL_ACP_STARTUP_RETRY_GENERATION] : undefined;
      if (retryGeneration !== undefined && sessionRuntimeGenerationMatches(sessionId, retryGeneration)
        && routeUnchanged && !stopRequested && !latest.queuePaused && !latest.autoResumePending
        && !item.orcaReportDelivery && !isAutomaticOriginItem(item)
        && this.drainRowAtFront(sessionId, latest, item.clientId) === item && !this.localAcpStartupRetries.has(item)) {
        const recovery = latest.recovery;
        const route = latest.queuedRoute;
        this.localAcpStartupRetries.set(item, recovery);
        this.queueHeadWaits.set(recovery, null);
        const timer = setTimeout(() => {
          if (this.states.get(sessionId)?.recovery !== recovery) return;
          if (this.drainRowAtFront(sessionId, latest, item.clientId) !== item || latest.queuedRoute !== route || !sessionRuntimeGenerationMatches(sessionId, retryGeneration)
            || this.deps.mayStartQueuedDispatch?.(sessionId) === false
            || this.explainDrainBlockGate(sessionId, latest, recovery) !== null) {
            this.queueHeadWaits.delete(recovery);
            this.notifyRejectedUserTurn(sessionId, item);
            this.notifyUndispatchedInputFailure(sessionId, item, latest, 'queue-head');
            return;
          }
          log.info('retrying local ACP startup after shared service timeout', { sessionId, clientId: item.clientId });
          this.localAcpRetryGenerations.set(item, retryGeneration);
          this.resumeQueueHeadWait(sessionId, recovery, 'local-acp-startup-retry');
        }, 2_000);
        timer.unref?.();
        this.emit(sessionId);
        return;
      }
      if (result.kind === 'host-send' && result.startupAdmission === 'subscription-account-unavailable'
        && item.origin?.kind === 'orca' && !item.orcaReportDelivery
        && !stopRequested && this.drainRowAtFront(sessionId, latest, item.clientId) === item && !this.workerSubscriptionRetryUsed.has(item)) {
        this.workerSubscriptionRetryUsed.add(item);
        const recovery = latest.recovery;
        this.queueHeadWaits.set(recovery, null);
        const timer = setTimeout(() => this.resumeQueueHeadWait(sessionId, recovery), 10_000);
        timer.unref?.();
        this.emit(sessionId);
        return;
      }
      if (result.kind === 'host-send' && result.accountReadRetryAt !== undefined && !stopRequested
        && this.drainRowAtFront(sessionId, latest, item.clientId) === item) {
        if (latest.remoteStartupLease?.clientId === item.clientId) this.cancelRemoteStartupLease(latest, { clearProjection: true });
        const recovery = latest.recovery;
        this.queueHeadWaits.set(recovery, null);
        latest.error = `[CODEX_ACCOUNT_READ_RETRY] retryAtMs=${result.accountReadRetryAt}`;
        const timer = setTimeout(() => this.resumeQueueHeadWait(sessionId, recovery),
          Math.max(0, result.accountReadRetryAt - Date.now()));
        timer.unref?.();
        this.emit(sessionId);
        return;
      }
      if (routeUnchanged && this.drainRowAtFront(sessionId, latest, item.clientId) === item &&
          result.kind === 'host-send' && result.code === 'LAZY_CREATE_FAILED' &&
          !isAutomaticOriginItem(item) && !item.sourcePlugin && !item.botTaskCoordination && !item.orcaReportDelivery &&
          parseAgentErrorCode(result.message)?.code === REMOTE_COMPAT_QUEUE_REFUSAL) {
        this.queuedRemoteCompatRefusals.add(item);
      }
      observeSendDiagnostic(() => { this.failedQueueHeads.add(item); });
      this.recordPreAcceptFailure(item, active, result);
      log.warn('send not dispatched; restored queue head', {
        sessionId,
        clientId: item.clientId,
        ...logFields,
      });
      const cancelledByUserBoundary =
        stopRequested &&
        result.kind === 'session-dispatch' &&
        result.reason === 'cancelled-before-dispatch';
      const startupAdmission = !item.orcaReportDelivery && result.kind === 'host-send'
        && result.startupAdmission === 'subscription-account-limited';
      const scheduledQuotaAdmission = startupAdmission && this.deps.isScheduledQuotaInput?.(item) === true;
      const startupFailureSignals = !blockStartupRecovery && !item.orcaReportDelivery && result.kind === 'host-send' && !startupAdmission
        ? { message, reason: result.code, ...(modelNotFound ? { sdkError: 'model_not_found' } : {}) }
        : null;
      const startupModelGroupRecoverable = !cancelledByUserBoundary && !stopRequested && !latest.autoResumePending
        && !!startupFailureSignals
        && this.isResumableTurnErrorCandidate(sessionId, message, startupFailureSignals, item);
      const remoteStartupTakeover = !blockStartupRecovery && !modelNotFound && !cancelledByUserBoundary && !stopRequested && !latest.autoResumePending
        && !startupAdmission && !startupModelGroupRecoverable && !item.orcaReportDelivery
        && result.kind === 'host-send' && result.code === 'LAZY_CREATE_FAILED'
        && this.drainRowAtFront(sessionId, latest, item.clientId) === item
        ? this.scheduleRemoteStartupRecovery(sessionId, latest, item, message, result)
        : null;
      if (!remoteStartupTakeover && latest.remoteStartupLease) {
        this.cancelRemoteStartupLease(latest);
      }
      if (!cancelledByUserBoundary && !startupAdmission && !startupModelGroupRecoverable && !remoteStartupTakeover) {
        this.notifyRejectedUserTurn(sessionId, item);
      }
      if (noAutomaticReplay && item.orcaReportDelivery) item.orcaReportDelivery.recoveryBlocked = true;
      else if (!cancelledByUserBoundary && !active.stoppedByUser) this.recoverOrcaReportPreparation(sessionId, latest, item, result);
      if (!stopRequested && !latest.autoResumePending
        && startupAdmission && !scheduledQuotaAdmission) {
        const signals = { reason: BOT_SUBSCRIPTION_STARTUP_ADMISSION_REASON };
        if (this.isResumableTurnErrorCandidate(sessionId, message, signals, item)) {
          const takeover = this.notifyResumableTurnError(sessionId, item, message, signals, false);
          if (takeover) {
            latest.autoResumePending = takeover;
            latest.autoResumeAttemptToken = takeover.sessionTotal;
          }
        }
      } else if (startupModelGroupRecoverable && startupFailureSignals) {
        const takeover = this.notifyResumableTurnError(sessionId, item, message, startupFailureSignals, false);
        if (takeover) {
          latest.autoResumePending = takeover;
          latest.autoResumeAttemptToken = takeover.sessionTotal;
        } else {
          this.notifyRejectedUserTurn(sessionId, item);
        }
      } else if (remoteStartupTakeover) {
        latest.autoResumePending = remoteStartupTakeover.info;
        latest.autoResumeAttemptToken = remoteStartupTakeover.attemptToken;
      }
      if (!cancelledByUserBoundary && startupAdmission
        && latest.autoResumePending?.reason !== BOT_SUBSCRIPTION_STARTUP_ADMISSION_REASON) {
        this.notifyRejectedUserTurn(sessionId, item);
      }
      if (item.origin?.kind === 'scheduler' && (modelNotFound || noAutomaticReplay)
        && !stopRequested && !latest.autoResumePending && this.drainRowAtFront(sessionId, latest, item.clientId) === item) {
        this.deps.onScheduledStartupRejected?.(sessionId, item, message);
      }
      if (!stopRequested && scheduledQuotaAdmission) {
        this.notifyUsageLimitedTurnError(sessionId, item, message, { usageLimit: true }, true);
      }
      this.emit(sessionId);
      if (
        !cancelledByUserBoundary &&
        !stopRequested &&
        !latest.autoResumePending &&
        !isUsageLimitCandidateCurrent(latest) &&
        !isNetworkRecoveryCandidateCurrent(latest) &&
        !scheduledQuotaAdmission && !blockStartupRecovery && !modelNotFound
      ) {
        const failureCode =
          parseAgentErrorCode(result.message)?.code ??
          (result.kind === 'host-send' ? result.code : undefined);
        const failureReason = result.kind === 'host-send' ? result.code : result.reason;
        this.notifyNetworkRecoverableError(
          sessionId,
          item,
          message,
          {
            ...(failureCode ? { code: failureCode } : {}),
            ...(failureReason ? { reason: failureReason } : {}),
          },
          true,
        );
      }
      if (!cancelledByUserBoundary && !stopRequested) {
        this.notifyUndispatchedInputFailure(sessionId, item, latest, 'queue-head');
      }
      if (isOrcaPeerDeliveryItem(item)) {
        void Promise.resolve(this.deps.onPeerDeliveryNotHandedOff?.(sessionId, item)).catch(() => undefined);
      }
      return;
    }

    if (latest.remoteStartupLease?.clientId === item.clientId) {
      this.cancelRemoteStartupLease(latest, { clearProjection: true });
    }
    if (item.autoResume) {
      this.settlePersistedAutoResumeSendFailure(sessionId, latest, item, result, message);
      return;
    }

    const cancelledBeforeDispatch = result.kind === 'session-dispatch' && result.reason === 'cancelled-before-dispatch';
    const cancelledScheduledRun = schedulerRunCancelled && cancelledBeforeDispatch;
    latest.activeTurn = null;
    latest.error = rewoundScheduler || cancelledScheduledRun ? null : message;
    clearErrorProjectionSignals(latest);
    if (latest.error && startupActionRequired) setErrorProjectionSignals(latest, startupActionRequired);
    latest.stickyError = null;
    const stopRequested = latest.queueAbortPending || active.stoppedByUser === true;
    const cancelledByUserBoundary = (stopRequested || schedulerRunCancelled) && cancelledBeforeDispatch;
    const schedulerOrigin = this.setActiveTurnRecovery(latest, item, {
      persistedFailure: !rewoundScheduler && !cancelledByUserBoundary,
      undispatched: true,
    }) === 'dropped-scheduler';
    const recovering = !rewoundScheduler && !cancelledByUserBoundary
      && !startupActionRequired
      && (this.recoverPersistedSchedulerPreparation(sessionId, latest, active, item, message, result)
        || this.recoverPersistedUndispatchedStartupFailure(
          sessionId,
          latest,
          item,
          message,
          result,
          stopRequested || noAutomaticReplay || cancelledBeforeDispatch,
          result.kind === 'host-send' ? result.code : undefined,
        ));
    if (!cancelledByUserBoundary) this.notifyRejectedUserTurn(sessionId, item);
    this.notifyUndispatchedUserTurn(
      sessionId,
      item,
      cancelledByUserBoundary ? 'cancelled' : 'failed',
      cancelledByUserBoundary ? undefined : message,
      !rewoundScheduler && !recovering && result.kind === 'session-dispatch' ? true : undefined,
    );
    if (latest.queueAbortPending && cancelledBeforeDispatch) {
      latest.queueAbortPending = false;
    }
    log.warn(
      recovering
        ? 'send not dispatched after persistence; retained scheduler automatic recovery'
        : schedulerOrigin
        ? 'send not dispatched after persistence; dropped scheduler prompt (no user retry)'
        : 'send not dispatched after persistence; kept active-turn recovery',
      {
        sessionId,
        clientId: item.clientId,
        ...logFields,
      },
    );
    if (!cancelledByUserBoundary && !rewoundScheduler) {
      this.persistTerminalSendError(sessionId, message, recovering ? latest.autoResumeAttemptToken ?? undefined : undefined);
      this.notifyPersistedSendRejected(sessionId, message, item, recovering);
    }
    this.emit(sessionId);
    if (
      !cancelledByUserBoundary &&
      !rewoundScheduler &&
      !recovering &&
      !startupActionRequired &&
      !stopRequested &&
      !latest.autoResumePending &&
      !isUsageLimitCandidateCurrent(latest) &&
      !isNetworkRecoveryCandidateCurrent(latest) &&
      latest.recovery?.kind === 'active-turn'
    ) {
      const failureCode =
        parseAgentErrorCode(result.message)?.code ??
        (result.kind === 'host-send' ? result.code : undefined);
      const failureReason = result.kind === 'host-send' ? result.code : result.reason;
      this.notifyNetworkRecoverableError(
        sessionId,
        item,
        message,
        {
          ...(failureCode ? { code: failureCode } : {}),
          ...(failureReason ? { reason: failureReason } : {}),
        },
        false,
      );
    }
    if (!cancelledByUserBoundary && !rewoundScheduler && !recovering && !stopRequested) {
      this.notifyUndispatchedInputFailure(sessionId, item, latest, 'active-turn');
    }
    if (schedulerOrigin && !recovering) this.scheduleDrain(sessionId, 'scheduler-prompt-cancelled');
    this.deps.onQueueEmptied?.(sessionId);
    const diagnostic = result.kind === 'session-dispatch' && result.reason === 'provider-rejected-before-dispatch'
      ? remoteRejection
      : undefined;
    recordSendDiagnostic('send not dispatched after persistence', diagnostic?.stage ?? 'unobserved', () => ({
      hop: 'unobserved', stage: 'unobserved', ...diagnostic, queueStage: active.dispatchLifecycle,
      persisted: active.persisted, generation: active.generation, clientRef: sendDiagnosticRef(item.clientId),
      outcome: result.kind === 'session-dispatch' ? result.reason : 'host-send-failure',
    }));
  }

  private deferCompactAfterSessionRunning(
    sessionId: string,
    active: ActiveTurn,
    request: PendingCompactRequest,
    reason: string,
    error: string,
  ): AgentInputProjection {
    const latest = this.getState(sessionId);
    if (!this.isActiveTurnCurrent(sessionId, active)) return this.getProjection(sessionId);
    latest.activeTurn = null;
    if (!latest.pendingCompacts.includes(request)) {
      latest.pendingCompacts = [request, ...latest.pendingCompacts];
    }
    latest.error = null;
    clearErrorProjectionSignals(latest);
    latest.stickyError = null;
    latest.recovery = null;
    log.info('compact hit SESSION_RUNNING race; requeued until active turn finishes', {
      sessionId,
      reason,
      error,
    });
    this.emit(sessionId);
    this.scheduleSessionRunningRetry(sessionId, `compact:${reason}`);
    return this.getProjection(sessionId);
  }

  private deferQueueHeadForCredentialSwitch(
    sessionId: string,
    active: ActiveTurn,
    item: AgentInputQueuedMessage,
    result: Extract<AgentInputSendResult, { kind: 'host-send' }>,
  ): void {
    const latest = this.getState(sessionId);
    if (!this.isActiveTurnCurrent(sessionId, active)) return;
    latest.activeTurn = null;
    if (
      this.abandonAutoResumeAfterTransientFailure(sessionId, latest, item, 'credential-switch-busy')
    ) {
      return;
    }
    this.requeueAfterTransientDispatchFailure(sessionId, latest, active, item);
    latest.error = null;
    clearErrorProjectionSignals(latest);
    latest.stickyError = null;
    latest.recovery = null;
    latest.credentialSwitchWait = {
      clientId: item.clientId,
      blockedBySessionIds: [...(result.busySessionIds ?? [])],
    };
    log.info('send hit credential switch busy; waiting for blocking sessions', {
      sessionId,
      clientId: item.clientId,
      blockedBySessionIds: latest.credentialSwitchWait.blockedBySessionIds,
      message: result.message,
    });
    this.emit(sessionId);
    this.scheduleCredentialSwitchRetry(sessionId);
  }

  refreshTailRecovery(sessionId: string): void {
    const state = this.states.get(sessionId);
    if (!state) return;
    if (state.pendingQueue.length || this.idleHeads.has(state)) this.observeIdleHead(sessionId, state);
    this.republishTailRecoveryIfChanged(sessionId, state);
  }

  onExternalTurnSettled(settledSessionId: string): void {
    this.refreshTailRecovery(settledSessionId);
    const settledState = this.states.get(settledSessionId);
    if (
      settledState
      && !this.isDispatchBoundaryBusy(settledSessionId, settledState)
      && (
        this.drainQueueHead(settledSessionId, settledState) !== undefined
        || this.getDrainableCompact(settledSessionId, settledState) !== null
      )
    ) {
      this.clearSessionRunningRetry(settledState);
      this.scheduleDrain(settledSessionId, 'external-turn-settled');
    }
    for (const [sessionId, state] of this.states) {
      if (sessionId === settledSessionId) continue;
      const wait = state.credentialSwitchWait;
      if (!wait) continue;
      if (
        wait.blockedBySessionIds.length > 0 &&
        !wait.blockedBySessionIds.includes(settledSessionId)
      ) {
        continue;
      }
      this.scheduleDrain(sessionId, 'credential-switch-blocker-settled');
    }
  }

  refreshQueuedRoute(
    sessionId: string,
    route: Pick<AgentInputCreateOpts, 'model' | 'providerId' | 'effort' | 'fastMode'>,
  ): void {
    const state = this.getState(sessionId);
    state.queuedRoute = { ...route };
    for (const item of state.pendingQueue) {
      this.queuedRemoteCompatRefusals.delete(item);
      rebaseQueuedItemRoute(item, route);
    }
    const active = state.activeTurn;
    if (active && !active.persisted) {
      for (const item of active.batchItems ?? (active.item ? [active.item] : [])) rebaseQueuedItemRoute(item, route);
    }
    for (const compact of state.pendingCompacts) {
      compact.createOpts.model = route.model;
      compact.createOpts.providerId = route.providerId;
      compact.createOpts.effort = route.effort;
      compact.createOpts.fastMode = route.fastMode;
    }
    this.emit(sessionId);
  }

  retryStaleQueueBoundary(sessionId: string, clientId: string): void {
    const state = this.states.get(sessionId);
    if (!state?.pendingQueue.some((item) => item.clientId === clientId)) return;
    if (
      this.deps.isLiveSessionPresent?.(sessionId) !== true ||
      this.deps.isLiveTurnRunning?.(sessionId) !== false ||
      (state.activeTurn === null && !this.deps.isTurnRunning(sessionId))
    ) return;
    this.scheduleDrain(sessionId, 'stored-steer-no-active-turn');
  }

  wakeSession(sessionId: string, reason: string): void {
    this.scheduleDrain(sessionId, reason);
  }

  private deferQueueHeadForBotCapabilityRefresh(
    sessionId: string,
    state: SessionInputState,
    head: AgentInputQueuedMessage,
    refreshVersion: number,
  ): void {
    const previous = this.botCapabilityRefreshWaits.get(head);
    const wait = previous ?? { waiting: true, timer: null };
    wait.waiting = state.botCapabilityRefreshVersion === refreshVersion;
    this.botCapabilityRefreshWaits.set(head, wait);
    if (!wait.waiting) {
      this.scheduleDrain(sessionId, 'bot-capability-refresh-ready');
    } else if (!previous) {
      const timer = setTimeout(() => {
        wait.timer = null;
        wait.waiting = false;
        const currentHead = this.drainQueueHead(sessionId, state);
        if (this.states.get(sessionId) === state && currentHead && this.botCapabilityRefreshWaits.get(currentHead) === wait) {
          this.scheduleDrain(sessionId, 'bot-capability-refresh-retry');
        }
      }, BOT_CAPABILITY_REFRESH_RETRY_DELAY_MS);
      timer.unref?.();
      wait.timer = timer;
    }
  }

  private deferQueueHeadForDatabase(
    sessionId: string,
    state: SessionInputState,
    active: ActiveTurn,
    head: AgentInputQueuedMessage,
    failure: unknown,
  ): void {
    state.activeTurn = null;
    this.requeueAfterTransientDispatchFailure(sessionId, state, active, head);
    this.clearCredentialSwitchWait(state);
    state.error = null;
    clearErrorProjectionSignals(state);
    state.stickyError = null;
    state.recovery = null;
    if (this.drainRowAtFront(sessionId, state, head.clientId) !== head) {
      this.emit(sessionId);
      this.scheduleDrain(sessionId, 'database-wait-head-moved');
      return;
    }
    const attempt = (this.databaseRetryAttempts.get(head) ?? 0) + 1;
    this.databaseRetryAttempts.set(head, attempt);
    const delayMs = DATABASE_RETRY_DELAYS_MS[Math.min(attempt, DATABASE_RETRY_DELAYS_MS.length) - 1]!;
    const recovery: NonNullable<AgentInputRecovery> = { kind: 'queue-head', clientId: head.clientId };
    state.recovery = recovery;
    this.undispatchedQueueHeadRecoveries.add(recovery);
    this.queueHeadWaits.set(recovery, null);
    if (attempt > DATABASE_RETRY_QUIET_ATTEMPTS) state.error = errorMessage(failure);
    log.warn('database unavailable before dispatch; queue head will retry', {
      sessionId,
      clientId: head.clientId,
      attempt,
      delayMs,
      error: errorMessage(failure),
    });
    const timer = setTimeout(() => this.resumeQueueHeadWait(sessionId, recovery, 'database-retry'), delayMs);
    timer.unref?.();
    this.emit(sessionId);
  }

  onRemoteAccountDeviceReady(deviceId: string): void {
    for (const [sessionId, state] of this.states) {
      const recovery = state.recovery;
      if (recovery && this.queueHeadWaits.get(recovery) === deviceId) this.resumeQueueHeadWait(sessionId, recovery);
    }
  }

  private resumeQueueHeadWait(sessionId: string, recovery: NonNullable<AgentInputRecovery>, reason = 'account-recheck'): void {
    const state = this.states.get(sessionId);
    if (state?.recovery !== recovery || recovery.kind !== 'queue-head' || !this.queueHeadWaits.has(recovery)) return;
    if (!this.drainRowAtFront(sessionId, state, recovery.clientId)) {
      if (this.clearDisplacedQueueHeadWait(state, sessionId)) {
        this.scheduleDrain(sessionId, 'account-wait-head-moved');
        this.emit(sessionId);
      }
      return;
    }
    state.recovery = null;
    if (this.queueHeadWaits.get(recovery) === null) {
      state.error = null;
      clearErrorProjectionSignals(state);
    }
    this.scheduleDrain(sessionId, reason);
    this.emit(sessionId);
  }

  private clearDisplacedQueueHeadWait(state: SessionInputState, sessionId?: string): boolean {
    const recovery = state.recovery;
    if (recovery?.kind !== 'queue-head' || !this.queueHeadWaits.has(recovery) ||
      (sessionId !== undefined
        ? this.drainRowAtFront(sessionId, state, recovery.clientId)
        : queueRowAtFront(state.pendingQueue, recovery.clientId))) return false;
    if (this.queueHeadWaits.get(recovery) === null) {
      state.error = null;
      clearErrorProjectionSignals(state);
    }
    state.recovery = null;
    return true;
  }

  private reconcileDisplacedQueueHeadWaits(sessionId: string, state: SessionInputState): {
    queueHeadWait: boolean;
    remoteStartupLease: boolean;
    credentialSwitchWait: boolean;
  } {
    const queueHeadWait = this.clearDisplacedQueueHeadWait(state, sessionId);
    let remoteStartupLease = false;
    if (
      state.remoteStartupLease &&
      state.activeTurn?.item?.clientId !== state.remoteStartupLease.clientId &&
      !this.drainRowAtFront(sessionId, state, state.remoteStartupLease.clientId)
    ) {
      const leaseClientId = state.remoteStartupLease.clientId;
      this.cancelRemoteStartupLease(state, { clearProjection: true });
      remoteStartupLease = true;
      if (
        state.recovery?.kind === 'queue-head' &&
        state.recovery.clientId === leaseClientId &&
        !this.drainRowAtFront(sessionId, state, state.recovery.clientId)
      ) {
        state.recovery = null;
        state.error = null;
        clearErrorProjectionSignals(state);
        state.stickyError = null;
      }
    }
    let credentialSwitchWait = false;
    if (
      state.credentialSwitchWait &&
      !this.drainRowAtFront(sessionId, state, state.credentialSwitchWait.clientId)
    ) {
      this.clearCredentialSwitchWait(state);
      credentialSwitchWait = true;
    }
    return { queueHeadWait, remoteStartupLease, credentialSwitchWait };
  }

  onBotRouteIdleBoundary(sessionId: string): void {
    const state = this.states.get(sessionId);
    const head = state ? this.drainQueueHead(sessionId, state) : undefined;
    if (head && this.botRouteIdleWaits.get(head)?.()) this.scheduleDrain(sessionId, 'bot-route-idle');
  }

  onBotCapabilityRefreshReady(sessionId: string): void {
    this.onBotRouteIdleBoundary(sessionId);
    const state = this.states.get(sessionId);
    if (!state) return;
    state.botCapabilityRefreshVersion += 1;
    for (const item of state.pendingQueue) {
      const wait = this.botCapabilityRefreshWaits.get(item);
      if (!wait) continue;
      if (wait.timer) clearTimeout(wait.timer);
      wait.timer = null;
      wait.waiting = false;
      this.scheduleDrain(sessionId, 'bot-capability-refresh-ready');
    }
  }

  private scheduleCredentialSwitchRetry(sessionId: string): void {
    const state = this.getState(sessionId);
    if (state.credentialSwitchRetryTimer) {
      if (state.credentialSwitchRetryGeneration === state.generation) return;
      this.clearCredentialSwitchRetry(state);
    }
    const generation = state.generation;
    state.credentialSwitchRetryGeneration = generation;
    state.credentialSwitchRetryTimer = setTimeout(() => {
      const latest = this.getState(sessionId);
      latest.credentialSwitchRetryTimer = null;
      latest.credentialSwitchRetryGeneration = null;
      if (latest.generation !== generation) return;
      if (!latest.credentialSwitchWait) return;
      if (!this.drainRowAtFront(sessionId, latest, latest.credentialSwitchWait.clientId)) {
        this.clearCredentialSwitchWait(latest);
        this.emit(sessionId);
        return;
      }
      this.scheduleDrain(sessionId, 'credential-switch-retry');
      this.scheduleCredentialSwitchRetry(sessionId);
    }, CREDENTIAL_SWITCH_RETRY_DELAY_MS);
  }

  private clearCredentialSwitchRetry(state: SessionInputState): void {
    if (state.credentialSwitchRetryTimer) {
      clearTimeout(state.credentialSwitchRetryTimer);
    }
    state.credentialSwitchRetryTimer = null;
    state.credentialSwitchRetryGeneration = null;
  }

  private clearCredentialSwitchWait(state: SessionInputState): void {
    state.credentialSwitchWait = null;
    this.clearCredentialSwitchRetry(state);
  }

  private remoteStartupNow(): number {
    return this.deps.remoteStartupRecovery?.now?.() ?? Date.now();
  }

  private clearRemoteStartupLeaseWait(
    lease: NonNullable<SessionInputState['remoteStartupLease']>,
  ): void {
    if (lease.timer !== null) {
      const clearTimer = this.deps.remoteStartupRecovery?.clearTimer ?? ((t) => clearTimeout(t));
      clearTimer(lease.timer);
      lease.timer = null;
    }
    if (lease.offRecovered) {
      lease.offRecovered();
      lease.offRecovered = null;
    }
    lease.awaitingWake = false;
  }

  private cancelRemoteStartupLease(
    state: SessionInputState,
    opts?: { clearProjection?: boolean },
  ): void {
    const lease = state.remoteStartupLease;
    if (lease) {
      this.clearRemoteStartupLeaseWait(lease);
      if (!lease.abortController.signal.aborted) {
        lease.abortController.abort();
      }
      state.remoteStartupLease = null;
      if (state.autoResumeAttemptToken === lease.attemptToken) {
        state.autoResumeAttemptToken = null;
      }
    }
    if (opts?.clearProjection && state.autoResumePending?.reason === REMOTE_STARTUP_RESTART_RECOVERY_REASON) {
      state.autoResumePending = null;
      if (state.autoResumeAttemptToken !== null && state.autoResumeAttemptToken < 0) {
        state.autoResumeAttemptToken = null;
      }
    }
  }

  disposeRemoteStartupRecoveries(): void {
    for (const state of this.states.values()) {
      this.cancelRemoteStartupLease(state, { clearProjection: true });
    }
  }

  private scheduleRemoteStartupRecovery(
    sessionId: string,
    state: SessionInputState,
    item: AgentInputQueuedMessage,
    message: string,
    result: HostSendOutcome,
  ): { info: AutoResumeInfo; attemptToken: number } | null {
    const port = this.deps.remoteStartupRecovery;
    if (!port) return null;
    if (!isRemoteStartupRestartRecoverableError(message, result.startupReplayScope)) {
      this.cancelRemoteStartupLease(state);
      return null;
    }
    const rawRemoteDeviceId = result.remoteAgentDeviceId
      ?? (!item.createOpts?.remoteHostId && typeof item.createOpts?.agentDeviceId === 'string' && item.createOpts.agentDeviceId.length > 0
        ? item.createOpts.agentDeviceId
        : null);
    const agentDeviceId = port.resolvePeer
      ? port.resolvePeer(sessionId, rawRemoteDeviceId)
      : rawRemoteDeviceId;
    if (!agentDeviceId) {
      this.cancelRemoteStartupLease(state);
      return null;
    }
    let ownerScope: string | null = null;
    if (port.getOwnerScope) {
      ownerScope = port.getOwnerScope();
      if (ownerScope === null) {
        this.cancelRemoteStartupLease(state, { clearProjection: true });
        return null;
      }
    }

    const current = this.remoteStartupNow();
    const existing = state.remoteStartupLease;
    let used = 0;
    let deadlineAt = current + REMOTE_STARTUP_WINDOW_MS;
    if (existing) {
      const sameClient = existing.clientId === item.clientId && existing.ownerScope === ownerScope;
      used = sameClient ? existing.used : 0;
      deadlineAt = sameClient ? existing.deadlineAt : current + REMOTE_STARTUP_WINDOW_MS;
      this.cancelRemoteStartupLease(state);
      if (sameClient && current >= deadlineAt) {
        return null;
      }
    }

    const restarting = port.isPeerRestarting?.(agentDeviceId) === true;
    const maxAttempts = remoteStartupRestartMaxAttempts(restarting);
    if (used >= maxAttempts || current >= deadlineAt) {
      return null;
    }

    const attempt = used + 1;
    const attemptToken = -++this.remoteStartupAttemptSeq;
    state.remoteStartupSessionTotal += 1;
    const abortController = new AbortController();
    const info: AutoResumeInfo = {
      reason: REMOTE_STARTUP_RESTART_RECOVERY_REASON,
      attempt,
      maxAttempts,
      sessionTotal: state.remoteStartupSessionTotal,
      error: message,
      ...(restarting ? { providerRestarting: true as const } : {}),
    };
    const lease: NonNullable<SessionInputState['remoteStartupLease']> = {
      clientId: item.clientId,
      agentDeviceId,
      ownerScope,
      deadlineAt,
      used: attempt,
      attemptToken,
      timer: null,
      offRecovered: null,
      abortController,
      errorMessage: message,
      info,
      awaitingWake: true,
    };
    state.remoteStartupLease = lease;

    const isLeaseCurrent = (): boolean => {
      const live = this.states.get(sessionId);
      return live === state && live.remoteStartupLease === lease && !abortController.signal.aborted;
    };

    const isOwnerScopeCurrent = (): boolean =>
      lease.ownerScope === null || port.getOwnerScope?.() === lease.ownerScope;

    const abandonLease = (): void => {
      if (!isLeaseCurrent()) return;
      this.abandonAutoResume(sessionId, message, attemptToken);
      if (state.remoteStartupLease === lease) {
        this.cancelRemoteStartupLease(state, { clearProjection: true });
      }
    };

    const fire = (): void => {
      if (!isLeaseCurrent() || !lease.awaitingWake) return;
      this.clearRemoteStartupLeaseWait(lease);
      if (!isOwnerScopeCurrent()) {
        this.cancelRemoteStartupLease(state, { clearProjection: true });
        return;
      }
      if (state.queueAbortPending || !this.drainRowAtFront(sessionId, state, lease.clientId)) {
        abandonLease();
        return;
      }
      if (this.remoteStartupNow() >= lease.deadlineAt) {
        abandonLease();
        return;
      }
      void Promise.resolve()
        .then(() => port.isEligible(sessionId, abortController.signal))
        .then(async (eligible) => {
          if (!isLeaseCurrent()) return;
          if (!isOwnerScopeCurrent()) {
            this.cancelRemoteStartupLease(state, { clearProjection: true });
            return;
          }
          if (
            !eligible
            || state.queueAbortPending
            || !this.drainRowAtFront(sessionId, state, lease.clientId)
            || this.remoteStartupNow() >= lease.deadlineAt
          ) {
            abandonLease();
            return;
          }
          const outcome = await this.autoRetryLastError(sessionId, attemptToken);
          if (!isLeaseCurrent()) return;
          if (outcome === 'no-progress') {
            abandonLease();
          } else if (outcome === 'superseded') {
            this.cancelRemoteStartupLease(state);
          }
        })
        .catch((error: unknown) => {
          if (!isLeaseCurrent()) return;
          if (!isOwnerScopeCurrent()) {
            this.cancelRemoteStartupLease(state, { clearProjection: true });
            return;
          }
          log.warn('remote startup restart recovery retry failed', {
            sessionId,
            attempt,
            error: error instanceof Error ? error.message : String(error),
          });
          abandonLease();
        });
    };

    const setTimer = port.setTimer ?? ((fn, ms) => {
      const t = setTimeout(fn, ms);
      (t as { unref?: () => void }).unref?.();
      return t;
    });
    const remainingMs = Math.max(0, deadlineAt - current);
    const delay = remoteStartupRestartBackoffMs(attempt, remainingMs, port.delayMs);
    lease.timer = setTimer(fire, delay);
    if (port.onPeerRecovered) {
      lease.offRecovered = port.onPeerRecovered(agentDeviceId, fire);
    }

    log.info('remote startup transient failure; scheduling silent retry', {
      sessionId,
      clientId: item.clientId,
      attempt,
      maxAttempts,
      restarting,
    });
    return { info, attemptToken };
  }

  private deferQueueHeadAfterSessionRunning(
    sessionId: string,
    active: ActiveTurn,
    item: AgentInputQueuedMessage,
    reason: string,
    error: string,
  ): void {
    const latest = this.getState(sessionId);
    if (!this.isActiveTurnCurrent(sessionId, active)) return;
    latest.activeTurn = null;
    if (this.abandonAutoResumeAfterTransientFailure(sessionId, latest, item, 'session-running')) {
      return;
    }
    this.requeueAfterTransientDispatchFailure(sessionId, latest, active, item);
    latest.error = null;
    clearErrorProjectionSignals(latest);
    latest.stickyError = null;
    latest.recovery = null;
    log.info('send hit SESSION_RUNNING race; restored queue head until active turn finishes', {
      sessionId,
      clientId: item.clientId,
      reason,
      error,
    });
    this.emit(sessionId);
    this.scheduleSessionRunningRetry(sessionId, `send:${reason}`);
  }

  private requeueAfterTransientDispatchFailure(
    sessionId: string,
    state: SessionInputState,
    active: ActiveTurn,
    item: AgentInputQueuedMessage,
  ): void {
    this.restoreBatchRows(state, [item], active.queueOrderAtPickup);
    if (active.bypassQueuePause && this.drainRowAtFront(sessionId, state, item.clientId) === item) this.pauseBypassInputs.add(item);
  }

  private retainUnconfirmedSteer(state: SessionInputState, item: AgentInputQueuedMessage): void {
    if (item.orcaReportDelivery) item.orcaReportDelivery.steerUnconfirmed = true;
    this.prependQueueHeadIfMissing(state, item);
    state.queuePaused = true;
    state.queuePausedByRestore = false;
    state.uncertainDeliveryClientId = item.clientId;
  }

  private isolateUncertainPeerSteer(
    state: SessionInputState,
    item: AgentInputQueuedMessage,
    correlation?: PeerSteerCorrelation,
  ): void {
    item.orcaPeerDelivery = {
      ...(item.orcaPeerDelivery ?? {}),
      peerRole: 'peer',
      steerState: 'uncertain',
      ...(correlation?.messageUuid ? { steerMessageUuid: correlation.messageUuid } : {}),
      ...(correlation?.sessionInstanceId ? { steerSessionInstanceId: correlation.sessionInstanceId } : {}),
      ...(typeof correlation?.turnGeneration === 'number' ? { steerTurnGeneration: correlation.turnGeneration } : {}),
    };
    if (!state.pendingQueue.some((queued) => queued.clientId === item.clientId)) {
      state.pendingQueue = [...state.pendingQueue, item];
    }
    this.rememberEnqueuedClientId(state, item.clientId);
  }

  private materializeInFlightPeerSteers(
    state: SessionInputState,
    intent: 'drop' | 'keep-pause' | 'keep',
  ): void {
    for (const clientId of state.steeringQueueClientIds) {
      const item =
        state.pendingQueue.find((queued) => queued.clientId === clientId) ??
        state.directSteeringItems.find((entry) => entry.clientId === clientId) ??
        (state.activeTurn?.item?.clientId === clientId ? state.activeTurn.item : undefined);
      if (!item || !isOrcaPeerDeliveryItem(item)) continue;
      this.isolateUncertainPeerSteer(state, item, state.inFlightPeerSteerCorrelations.get(clientId));
      this.materializedPeerSteerIntents.set(item, intent);
    }
  }

  private hasMaterializedPeerSteer(
    state: SessionInputState,
    clientId: string,
    messageUuid: string,
  ): boolean {
    return state.pendingQueue.some(
      (queued) =>
        queued.clientId === clientId
        && isUncertainPeerSteerItem(queued)
        && queued.orcaPeerDelivery?.steerMessageUuid === messageUuid,
    );
  }

  private removeMaterializedPeerSteer(
    sessionId: string,
    state: SessionInputState,
    item: AgentInputQueuedMessage,
    messageUuid: string,
    opts: { restoreQueuedIfPreserved: boolean; markSettled?: boolean },
  ): boolean {
    const index = state.pendingQueue.findIndex(
      (queued) =>
        queued.clientId === item.clientId
        && isUncertainPeerSteerItem(queued)
        && queued.orcaPeerDelivery?.steerMessageUuid === messageUuid,
    );
    if (index < 0) return false;
    const existing = state.pendingQueue[index]!;
    const intent = this.materializedPeerSteerIntents.get(existing);
    this.materializedPeerSteerIntents.delete(existing);
    if (opts.restoreQueuedIfPreserved && intent && intent !== 'drop') {
      const restored = stripUncertainPeerSteerState(existing);
      state.pendingQueue = state.pendingQueue.map((queued, i) => (i === index ? restored : queued));
      if (intent === 'keep-pause' && state.lastStopPauseQueue) {
        state.queuePaused = true;
        state.queuePausedByRestore = false;
      }
      return true;
    }
    state.pendingQueue = state.pendingQueue.filter((_, i) => i !== index);
    this.removePendingCompactWaitClientId(state, item.clientId);
    state.queueEditLocks.delete(item.clientId);
    if (state.pendingQueue.length === 0) state.queuePaused = false;
    if (opts.markSettled) {
      state.settledUncertainPeerClientIds.add(item.clientId);
    } else {
      state.recentEnqueuedClientIds = state.recentEnqueuedClientIds.filter((id) => id !== item.clientId);
      if (opts.restoreQueuedIfPreserved) {
        this.discardQueuedMessage(sessionId, existing);
      }
    }
    return true;
  }

  private prependQueueHeadIfMissing(state: SessionInputState, item: AgentInputQueuedMessage): void {
    if (state.pendingQueue.some((q) => q.clientId === item.clientId)) return;
    state.pendingQueue = [item, ...state.pendingQueue];
    this.clearDisplacedQueueHeadWait(state);
    this.prependPendingCompactWaitClientId(state, item.clientId);
  }

  private removeQueuedAutoResumeDuplicate(
    sessionId: string,
    item: AgentInputQueuedMessage,
  ): void {
    const state = this.getState(sessionId);
    if (!state.pendingQueue.some((queued) => queued.clientId === item.clientId)) return;
    state.pendingQueue = state.pendingQueue.filter((queued) => queued.clientId !== item.clientId);
    this.removePendingCompactWaitClientId(state, item.clientId);
  }

  private getSessionRunningRetryPolicy(sessionId: string, state: SessionInputState, queuedTurn?: ActiveTurn): {
    ownerKey: SessionInputState['sessionRunningRetryOwnerKey'];
    delayMs: number;
  } {
    if (queuedTurn) {
      return {
        ownerKey: queuedTurn,
        delayMs: state.staleLiveIdleSinceMs === null ? QUEUED_TURN_CHECK_DELAY_MS : SESSION_RUNNING_RETRY_DELAY_MS,
      };
    }
    const compact = state.pendingCompacts[0];
    if (compact && this.isCompactRunnable(state, compact)) {
      return { ownerKey: 'compact', delayMs: SESSION_RUNNING_RETRY_DELAY_MS };
    }
    const head = this.drainQueueHead(sessionId, state);
    return {
      ownerKey: head ? `queue:${head.clientId}` : null,
      delayMs: head?.autoResume
        ? AUTO_RESUME_SESSION_RUNNING_RETRY_DELAY_MS
        : SESSION_RUNNING_RETRY_DELAY_MS,
    };
  }

  private canCheckQueuedTurn(sessionId: string, state: SessionInputState, active: ActiveTurn): boolean {
    const head = this.drainQueueHead(sessionId, state);
    if (!head || head.autoResume || this.isQueueItemEditLocked(state, head.clientId)) return false;
    if (!isActiveTurnDispatched(active) || active.vendorTurnGeneration === null || !active.dispatchedInstanceId) return false;
    if (active.pendingTerminalEvent || active.liveQuotaSendPending || active.stopped) return false;
    if (state.queuePaused || state.abortBoundaryToken || state.pendingExternalTerminalDone) return false;
    if (this.isSharedReconnectPending(sessionId) || this.deps.mayStartQueuedDispatch?.(sessionId) === false) return false;
    return !this.deps.hasPendingInteraction(sessionId) &&
      this.explainDrainBlockGate(sessionId, state) === 'dispatch-boundary-busy';
  }

  private scheduleSessionRunningRetry(
    sessionId: string,
    reason: string,
    queuedTurn?: ActiveTurn,
    inheritedSource?: EngineTurnRef | null,
  ): void {
    const state = this.getState(sessionId);
    const source = queuedTurn ? null : inheritedSource ?? this.readEngineTurn(sessionId, state);
    const policy = this.getSessionRunningRetryPolicy(sessionId, state, queuedTurn);
    if (state.sessionRunningRetryTimer) {
      if (
        state.sessionRunningRetryGeneration === state.generation &&
        state.sessionRunningRetryOwnerKey === policy.ownerKey &&
        state.sessionRunningRetryDelayMs === policy.delayMs
      ) {
        state.sessionRunningRetrySource = source;
        return;
      }
      this.clearSessionRunningRetry(state);
    }
    const generation = state.generation;
    const retryToken = Symbol('session-running-retry');
    state.sessionRunningRetryGeneration = generation;
    state.sessionRunningRetryOwnerKey = policy.ownerKey;
    state.sessionRunningRetryDelayMs = policy.delayMs;
    state.sessionRunningRetryToken = retryToken;
    state.sessionRunningRetrySource = source;
    state.sessionRunningRetryTimer = setTimeout(() => {
      const latest = this.getState(sessionId);
      if (
        latest.sessionRunningRetryToken !== retryToken ||
        latest.sessionRunningRetryGeneration !== generation
      ) {
        return;
      }
      const retrySource = latest.sessionRunningRetrySource;
      latest.sessionRunningRetryTimer = null;
      latest.sessionRunningRetryGeneration = null;
      latest.sessionRunningRetryOwnerKey = null;
      latest.sessionRunningRetryDelayMs = null;
      latest.sessionRunningRetryToken = null;
      latest.sessionRunningRetrySource = null;
      if (latest.generation !== generation) return;
      if (queuedTurn) {
        if (latest.activeTurn !== queuedTurn) return;
        if (!this.canCheckQueuedTurn(sessionId, latest, queuedTurn)) {
          latest.staleLiveIdleSinceMs = null;
          return;
        }
        const observed = this.readObservedCurrentTurnTerminal(sessionId);
        if (
          observed?.kind !== 'done' ||
          !this.observedMatchesBoundActiveTurn(queuedTurn, observed) ||
          readSessionInstanceId(this.deps.getTurnSessionIdentity?.(sessionId)) !== queuedTurn.dispatchedInstanceId
        ) {
          latest.staleLiveIdleSinceMs = null;
          this.scheduleSessionRunningRetry(sessionId, reason, queuedTurn);
          return;
        }
      }
      if (latest.pendingQueue.length === 0 && latest.pendingCompacts.length === 0) return;
      if (this.isDispatchBoundaryBusy(sessionId, latest)) {
        if (retrySource && this.mustWaitForTerminalOfLaterTurn(sessionId, latest, retrySource)) {
          this.scheduleSessionRunningRetry(sessionId, reason, undefined, retrySource);
          return;
        }
        if (this.tryReconcileStaleDispatchBoundary(sessionId, latest)) {
          this.scheduleDrain(sessionId, 'session-running-retry-reconciled');
          return;
        }
        if (queuedTurn && policy.delayMs === SESSION_RUNNING_RETRY_DELAY_MS) latest.staleLiveIdleSinceMs = null;
        this.scheduleSessionRunningRetry(sessionId, reason, queuedTurn, latest.activeTurn && retrySource);
        return;
      }
      this.scheduleDrain(sessionId, `session-running-retry:${reason}`);
    }, policy.delayMs);
    if (queuedTurn) state.sessionRunningRetryTimer.unref?.();
  }

  private markPendingExternalTerminalDone(sessionId: string, state: SessionInputState): void {
    state.pendingExternalTerminalDone = true;
    if (state.pendingExternalTerminalDoneTimer) return;
    const generation = state.generation;
    state.pendingExternalTerminalDoneTimer = setTimeout(() => {
      const latest = this.getState(sessionId);
      latest.pendingExternalTerminalDoneTimer = null;
      if (latest.generation !== generation) return;
      if (!latest.pendingExternalTerminalDone) return;
      latest.pendingExternalTerminalDone = false;
      this.emit(sessionId);
      this.scheduleDrain(sessionId, 'terminal-error-done-fallback');
    }, TERMINAL_DONE_FALLBACK_DELAY_MS);
  }

  private clearPendingExternalTerminalDone(state: SessionInputState): void {
    if (state.pendingExternalTerminalDoneTimer) {
      clearTimeout(state.pendingExternalTerminalDoneTimer);
    }
    state.pendingExternalTerminalDone = false;
    state.pendingExternalTerminalDoneTimer = null;
  }

  private scheduleDrainAfterExternalTurnSettles(sessionId: string, reason: string): void {
    const state = this.getState(sessionId);
    if (state.pendingQueue.length === 0 && state.pendingCompacts.length === 0) return;
    this.scheduleDrain(sessionId, reason);
    this.scheduleSessionRunningRetry(sessionId, reason);
  }

  private scheduleExternalTurnRetryIfNeeded(
    sessionId: string,
    state: SessionInputState,
    reason: string,
  ): void {
    const compact = state.pendingCompacts[0];
    const head = this.drainQueueHead(sessionId, state);
    const hasRunnableCompact = Boolean(compact && this.isCompactRunnable(state, compact));
    const hasRunnableQueueHead = Boolean(head && !this.isQueueItemEditLocked(state, head.clientId));
    if (!hasRunnableCompact && !hasRunnableQueueHead) return;
    if (state.activeTurn !== null) {
      const owner = state.sessionRunningRetryOwnerKey;
      if (state.sessionRunningRetryTimer && (owner === null || typeof owner === 'string')) {
        this.scheduleSessionRunningRetry(sessionId, reason, undefined, state.sessionRunningRetrySource);
      } else if (hasRunnableQueueHead && this.canCheckQueuedTurn(sessionId, state, state.activeTurn)) {
        this.scheduleSessionRunningRetry(sessionId, reason, state.activeTurn);
      }
      return;
    }
    if (state.recovery !== null) return;
    if (state.queuePaused || state.queueAbortPending) return;
    if (state.queueInteractionLocks.length > 0 || state.steeringQueueClientIds.length > 0) return;
    if (!this.deps.isTurnRunning(sessionId) && this.deps.isLiveTurnRunning?.(sessionId) !== true) return;
    this.scheduleSessionRunningRetry(sessionId, reason);
  }

  private clearSessionRunningRetry(state: SessionInputState): void {
    if (state.sessionRunningRetryTimer) {
      clearTimeout(state.sessionRunningRetryTimer);
    }
    state.sessionRunningRetryTimer = null;
    state.sessionRunningRetryGeneration = null;
    state.sessionRunningRetryOwnerKey = null;
    state.sessionRunningRetryDelayMs = null;
    state.sessionRunningRetryToken = null;
    state.sessionRunningRetrySource = null;
  }

  private requeuePreservedUndispatchedAutoResume(
    sessionId: string,
    state: SessionInputState,
    active: ActiveTurn,
  ): boolean {
    const item = active.item;
    if (!item?.autoResume) return false;
    state.generation += 1;
    state.activeTurn = null;
    if (this.abandonAutoResumeAfterTransientFailure(sessionId, state, item, 'unexpected-close')) {
      return false;
    }
    this.restoreBatchRows(state, [item], active.queueOrderAtPickup);
    state.error = null;
    clearErrorProjectionSignals(state);
    state.stickyError = null;
    state.recovery = null;
    return true;
  }

  private requeuePreservedAutoResumeIfAttemptCurrent(
    sessionId: string,
    state: SessionInputState,
    active: ActiveTurn,
    outcome?: unknown,
  ): boolean {
    const item = active.item;
    if (!item?.autoResume) return false;
    if (isTurnDispatchUnconfirmedError(outcome)) return false;
    if (active.pendingTerminalEvent?.type !== 'done') return false;
    if (!this.autoResumeAttemptIsCurrent(state, item)) return false;
    if (!this.requeuePreservedUndispatchedAutoResume(sessionId, state, active)) return true;
    this.emit(sessionId);
    this.scheduleDrain(sessionId, 'session-closed-preserved-auto-resume');
    return true;
  }

  private autoResumeAttemptIsCurrent(
    state: SessionInputState,
    item: AgentInputQueuedMessage,
  ): boolean {
    if (
      item.autoResumeInfo?.reason === USAGE_LIMIT_RESET_AUTO_RESUME_REASON ||
      item.autoResumeInfo?.reason === NETWORK_RECOVERY_AUTO_RESUME_REASON
    ) {
      return this.pendingAutoResumeRecoveries.get(item.clientId)?.stateRef === state;
    }
    const attemptToken = item.autoResumeInfo?.sessionTotal;
    return typeof attemptToken === 'number' && state.autoResumeAttemptToken === attemptToken;
  }

  private settlePersistedAutoResumeSendFailure(
    sessionId: string,
    state: SessionInputState,
    item: AgentInputQueuedMessage,
    outcome: unknown,
    message = errorMessage(outcome),
  ): void {
    const active = state.activeTurn;
    state.activeTurn = null;
    this.notifyPersistedSendRejected(sessionId, message, item);
    const outcomeUnknown = isTurnOutcomeUnknownError(outcome);
    if (outcomeUnknown || (isTurnDispatchUnconfirmedError(outcome) && this.autoResumeAttemptIsCurrent(state, item))) {
      this.commitAutoResumeDispatch(sessionId, item, 'unconfirmed');
      this.notifyUnconfirmedAutoResumeTurn(sessionId, item);
      state.error = message;
      clearErrorProjectionSignals(state);
      state.stickyError = null;
      if (outcomeUnknown) this.holdUnknownOutcome(state, item, active);
      this.notifyRejectedUserTurn(sessionId, item);
      this.persistTerminalSendError(sessionId, message);
      log.warn('auto-resume send unconfirmed after persist; committed without replay', {
        sessionId,
        clientId: item.clientId,
        error: message,
      });
      this.emit(sessionId);
      this.deps.onQueueEmptied?.(sessionId);
      return;
    }
    if (!isUndeliveredSend(outcome)) this.forgetUndeliveredRecovery(item);
    const parsedCode = parseAgentErrorCode(message)?.code;
    this.failAutoResumeBeforeDispatch(sessionId, item, { message, code: parsedCode, reason: parsedCode });
    this.emit(sessionId);
    this.deps.onQueueEmptied?.(sessionId);
  }

  private recordActiveTurnClosedBeforeSendOutcome(
    state: SessionInputState,
    active: ActiveTurn,
    preserveInputBoundary: boolean,
  ): void {
    if (preserveInputBoundary && active.vendorTurnGeneration === null) return;
    recordPendingTerminalEvent(active, { type: 'done' });
    state.error = null;
    clearErrorProjectionSignals(state);
    state.stickyError = null;
    state.recovery = null;
  }

  private handleActiveTurnClosedBeforeDispatch(
    sessionId: string,
    state: SessionInputState,
    active: ActiveTurn,
  ): void {
    const message = 'Session closed before dispatch completed';
    if (!active.item) {
      state.activeTurn = null;
      state.error = message;
      clearErrorProjectionSignals(state);
      state.stickyError = null;
      state.recovery = null;
      log.warn('control turn closed before dispatch completed', {
        sessionId,
        controlKind: active.controlKind,
      });
      return;
    }
    const item = active.item;
    if (active.persisted || (!active.persisting && active.batchPersistedClientIds?.has(item.clientId))) {
      state.activeTurn = null;
      state.error = message;
      clearErrorProjectionSignals(state);
      state.stickyError = null;
      const schedulerOrigin = this.setActiveTurnRecovery(state, item, {
        persistedFailure: true,
        undispatched: true,
      }) === 'dropped-scheduler';
      this.splitBatchBeforeDispatch(sessionId, state, active, item);
      this.notifyUndispatchedUserTurn(sessionId, item, 'failed', message);
      if (schedulerOrigin) this.notifyPersistedSendRejected(sessionId, message, item);
      log.warn(
        schedulerOrigin
          ? 'session closed before dispatch after persistence; dropped scheduler prompt (no user retry)'
          : 'session closed before dispatch after persistence; kept active-turn recovery',
        {
          sessionId,
          clientId: item.clientId,
        },
      );
      if (schedulerOrigin) this.scheduleDrain(sessionId, 'scheduler-prompt-session-closed');
      return;
    }

    if (active.persisting) {
      recordPendingTerminalEvent(active, { type: 'error', message });
      state.error = message;
      clearErrorProjectionSignals(state);
      state.recovery = null;
      return;
    }

    state.activeTurn = null;
    if (item.autoResume) {
      this.discardAutoResumeBeforeDispatch(sessionId, item);
      return;
    }
    this.restoreBatchRows(state, active.batchItems ?? [item], active.queueOrderAtPickup);
    state.error = message;
    clearErrorProjectionSignals(state);
    state.stickyError = null;
    state.recovery = { kind: 'queue-head', clientId: item.clientId };
  }

  private cancelPreSendActiveTurn(
    sessionId: string,
    state: SessionInputState,
    preserveQueue: boolean,
    options?: { allowUnreservedHostSend?: boolean },
  ): void {
    const active = state.activeTurn;
    if (!active || !isActiveTurnBeforeVendorDispatch(active, options)) return;
    this.abortInputBoundary(sessionId);
    state.generation += 1;
    state.activeTurn = null;
    const item = active.item;
    if (!item) return;
    if (active.batchItems && active.batchItems.length > 1) {
      if (!preserveQueue) {
        for (const member of active.batchItems) {
          if (active.batchPersistedClientIds?.has(member.clientId)) {
            this.notifyUndispatchedUserTurn(sessionId, member, 'cancelled');
          } else {
            this.discardQueuedMessage(sessionId, member);
            if (active.persistingClientId !== member.clientId) {
              state.recentEnqueuedClientIds = state.recentEnqueuedClientIds.filter(
                (id) => id !== member.clientId,
              );
              this.rememberQueueWithdrawal(state, member.clientId);
            }
          }
        }
        return;
      }
      if (!active.batchPersistedClientIds?.has(item.clientId)) {
        this.restoreBatchRows(state, active.batchItems, active.queueOrderAtPickup);
        return;
      }
      this.notifyUndispatchedUserTurn(sessionId, item, 'cancelled');
      this.setActiveTurnRecovery(state, item, { undispatched: true });
      this.splitBatchBeforeDispatch(sessionId, state, active, item);
      return;
    }
    if (active.persisted) {
      this.notifyUndispatchedUserTurn(sessionId, item, 'cancelled');
      if (preserveQueue) this.setActiveTurnRecovery(state, item, { undispatched: true });
      return;
    }
    if (!preserveQueue) {
      for (const member of active.batchItems ?? [item]) {
        this.discardQueuedMessage(sessionId, member);
        if (
          !active.persisting ||
          (active.persistingClientId !== undefined && active.persistingClientId !== member.clientId)
        ) {
          state.recentEnqueuedClientIds = state.recentEnqueuedClientIds.filter(
            (id) => id !== member.clientId,
          );
          this.rememberQueueWithdrawal(state, member.clientId);
        }
      }
      return;
    }
    this.restoreBatchRows(state, active.batchItems ?? [item], active.queueOrderAtPickup);
  }

  private supersedePendingAutoResumeRecoveries(sessionId: string): void {
    for (const [clientId, pending] of this.pendingAutoResumeRecoveries) {
      if (pending.sessionId === sessionId) {
        this.pendingAutoResumeRecoveries.delete(clientId);
        this.autoResumeDispatchAttempts.delete(clientId);
      }
    }
    const state = this.states.get(sessionId);
    if (state) {
      state.autoResumeAttemptToken = null;
      state.providerContinuationCandidate = undefined;
    }
  }

  restoreAutoResumeRecovery(
    sessionId: string,
    clientId: string,
    attemptToken: number | null,
  ): boolean {
    return this.settleAutoResumeRecovery(sessionId, clientId, attemptToken) === 'restored';
  }

  private settleAutoResumeRecovery(
    sessionId: string,
    clientId: string,
    attemptToken: number | null,
  ): 'missing' | 'superseded' | 'restored' {
    const pending = this.pendingAutoResumeRecoveries.get(clientId);
    if (!pending) return 'missing';
    const state = this.states.get(sessionId);
    if (
      pending.sessionId !== sessionId ||
      pending.attemptToken !== attemptToken ||
      state !== pending.stateRef ||
      (attemptToken !== null && state.autoResumeAttemptToken !== attemptToken)
    ) {
      return 'missing';
    }
    this.pendingAutoResumeRecoveries.delete(clientId);
    if ((this.tailFailureEpochs.get(state) ?? 0) !== pending.failureEpoch ||
      (state.errorInstanceId !== undefined && state.errorInstanceId !== pending.errorInstanceId)) {
      this.autoResumeDispatchAttempts.delete(clientId);
      return 'superseded';
    }
    state.error = pending.error;
    state.errorReason = pending.errorReason;
    state.errorInstanceId = pending.errorInstanceId;
    state.errorPersistBinding = pending.errorPersistBinding;
    state.toolLoop = pending.toolLoop;
    state.outputLimit = pending.outputLimit;
    state.actionRequired = pending.actionRequired;
    state.stickyError = pending.stickyError;
    state.recovery = pending.recovery;
    state.autoResumePending = pending.autoResumeInfo;
    this.emit(sessionId);
    return 'restored';
  }

  private discardAutoResumeBeforeDispatch(sessionId: string, item: AgentInputQueuedMessage): void {
    this.safetyRefusalRetryMeta.delete(item);
    this.autoResumeDispatchAttempts.delete(item.clientId);
    this.discardQueuedMessage(sessionId, item);
    this.discardReplayFollowers(sessionId, item);
  }

  private failAutoResumeBeforeDispatch(
    sessionId: string,
    item: AgentInputQueuedMessage,
    signals?: { message: string; code?: string; reason?: string },
  ): void {
    const recovery = this.pendingAutoResumeRecoveries.get(item.clientId)?.recovery;
    this.discardAutoResumeBeforeDispatch(sessionId, item);
    if (signals) {
      this.maybeNotifyNetworkRecoverableAfterAutoResumeDiscard(sessionId, signals.message, signals.code, signals.reason);
    }
    if (recovery && this.isRecoveryLeaseCurrent(sessionId, recovery)) {
      this.deps.onAutoResumeDispatchFailed?.(sessionId, item);
    }
  }

  private discardReplayFollowers(sessionId: string, head: AgentInputQueuedMessage): void {
    const replay = this.replayBatches.get(head);
    if (!replay) return;
    this.replayBatches.delete(head);
    const state = this.getState(sessionId);
    state.pendingQueue = state.pendingQueue.filter(item => !replay.followers.includes(item));
    for (const follower of replay.followers) {
      this.removePendingCompactWaitClientId(state, follower.clientId);
      this.autoResumeDispatchAttempts.delete(follower.clientId);
      this.discardQueuedMessage(sessionId, follower);
    }
  }

  private commitAutoResumeDispatch(
    sessionId: string,
    item: AgentInputQueuedMessage,
    confirmation: 'confirmed' | 'unconfirmed' = 'confirmed',
  ): void {
    const pending = this.pendingAutoResumeRecoveries.get(item.clientId);
    this.pendingAutoResumeRecoveries.delete(item.clientId);
    this.autoResumeDispatchAttempts.delete(item.clientId);
    const attemptToken = item.autoResumeInfo?.sessionTotal;
    const state = this.getState(sessionId);
    if (
      item.autoResume &&
      typeof attemptToken === 'number' &&
      state.autoResumeAttemptToken === attemptToken
    ) {
      const failedSteer = state.detachedSteerPersistenceError;
      if (
        confirmation === 'confirmed' &&
        pending?.stateRef === state &&
        pending.attemptToken === attemptToken &&
        failedSteer?.recoveryClientId === pending.recovery.item.clientId
      ) {
        state.detachedSteerPersistenceError = null;
      }
      state.autoResumeAttemptToken = null;
    }
  }

  private abandonAutoResumeAfterTransientFailure(
    sessionId: string,
    state: SessionInputState,
    item: AgentInputQueuedMessage,
    reason: string,
  ): boolean {
    if (!item.autoResume) return false;
    const attempts = (this.autoResumeDispatchAttempts.get(item.clientId) ?? 0) + 1;
    this.autoResumeDispatchAttempts.set(item.clientId, attempts);
    if (attempts < MAX_AUTO_RESUME_DISPATCH_ATTEMPTS) return false;

    this.autoResumeDispatchAttempts.delete(item.clientId);
    state.activeTurn = null;
    state.pendingQueue = state.pendingQueue.filter((queued) => queued.clientId !== item.clientId);
    this.removePendingCompactWaitClientId(state, item.clientId);
    this.clearCredentialSwitchWait(state);
    this.failAutoResumeBeforeDispatch(sessionId, item);
    log.warn('auto-resume dispatch budget exhausted while provider stayed busy', {
      sessionId,
      clientId: item.clientId,
      attempts,
      reason,
    });
    this.emit(sessionId);
    this.deps.onQueueEmptied?.(sessionId);
    if (state.pendingQueue.length > 0 || state.pendingCompacts.length > 0) {
      this.scheduleDrain(sessionId, 'auto-resume-budget-exhausted');
    }
    return true;
  }

  private cancelPreparedAutoResume(sessionId: string, state: SessionInputState): boolean {
    this.cancelRemoteStartupLease(state);
    const startupAdmissionInput = this.pendingStartupAdmissionInput(state);
    if (startupAdmissionInput) {
      state.autoResumePending = null;
      state.autoResumeAttemptToken = null;
      this.notifyRejectedUserTurn(sessionId, startupAdmissionInput);
      this.emit(sessionId);
    }
    const queuedClientIds = state.pendingQueue
      .filter((item) => item.autoResume)
      .map((item) => item.clientId);
    if (this.isContinuationOnlyAutoResume(sessionId)) {
      state.workerRecoveryAbandonment += 1;
    }
    this.supersedePendingAutoResumeRecoveries(sessionId);
    for (const clientId of queuedClientIds) this.remove(sessionId, clientId);

    const active = state.activeTurn;
    const item = active?.item;
    if (!active || !item?.autoResume || !isActiveTurnBeforeVendorDispatch(active)) {
      return queuedClientIds.length > 0 || startupAdmissionInput !== undefined;
    }
    const persisted = active.persisted;
    this.cancelPreSendActiveTurn(sessionId, state, false);
    this.emit(sessionId);
    this.scheduleDrain(sessionId, 'auto-resume-cancelled');
    log.info('cancelled prepared auto-resume', {
      sessionId,
      clientId: item.clientId,
      runId: item.origin?.kind === 'scheduler' ? item.origin.runId : undefined,
      persisted,
      queuedClientIds,
    });
    return true;
  }

  private fallbackPreparedAsTurn(
    sessionId: string,
    item: AgentInputQueuedMessage,
    removeFromQueue: boolean,
  ): void {
    const state = this.getState(sessionId);
    if (isAutomaticOriginItem(item)) {
      if (!isSchedulerOriginItem(item)) this.deps.onAutomaticEnqueue?.(sessionId, item);
    } else if (!isUiContinuationItem(item) && item.silent !== true) {
      this.deps.onUserEnqueue?.(sessionId);
      this.deps.previewQueuedUserTurn?.(sessionId, item);
    }
    this.abandonActiveTurnRecoveryForUserAction(state, this.isOwnerTakeoverInput(item));
    this.clearErrorUnlessQueueHeadBlocked(state, item.clientId);
    this.clearSteeringMarker(state, item.clientId);
    state.queueEditLocks.delete(item.clientId);
    const hadOtherPausedQueueItems =
      !removeFromQueue &&
      state.queuePaused &&
      state.pendingQueue.some((queued) => queued.clientId !== item.clientId);
    this.movePreparedItemToQueueFront(state, item);
    this.movePendingCompactWaitClientIdToFront(state, item.clientId);
    if (
      state.credentialSwitchWait &&
      !this.drainRowAtFront(sessionId, state, state.credentialSwitchWait.clientId)
    ) {
      this.clearCredentialSwitchWait(state);
    }
    if (!removeFromQueue) {
      this.priorityInputs.add(item);
    }
    if (hadOtherPausedQueueItems) {
      this.pauseBypassInputs.add(item);
    } else {
      state.queuePaused = false;
      state.queuePausedByRestore = false;
    }
    this.emit(sessionId);
    this.scheduleDrain(sessionId, 'steer-fallback');
  }

  private movePreparedItemToQueueFront(
    state: SessionInputState,
    item: AgentInputQueuedMessage,
  ): void {
    const existingIndex = state.pendingQueue.findIndex((q) => q.clientId === item.clientId);
    if (existingIndex >= 0) {
      state.pendingQueue.splice(existingIndex, 1);
    }
    state.pendingQueue.unshift(item);
  }

  private settleUnpersistedStoppedActiveTurn(
    sessionId: string,
    state: SessionInputState,
    active: ActiveTurn,
    fallbackItem: AgentInputQueuedMessage,
  ): void {
    if (active.unpersistedStoppedSettled) return;
    active.unpersistedStoppedSettled = true;
    const restored: AgentInputQueuedMessage[] = [];
    for (const member of active.batchItems ?? [fallbackItem]) {
      if (state.pendingQueue.some((q) => q.clientId === member.clientId)) continue;
      if (active.batchPersistedClientIds?.has(member.clientId)) {
        this.notifyUndispatchedUserTurn(sessionId, member, 'cancelled');
      } else if (
        active.stopPreservedQueue === true &&
        active.stopPauseResumeEpoch !== undefined &&
        !active.persisting &&
        !isRemoteExecBackgroundWakeupClientId(member.clientId)
      ) {
        restored.push(member);
      } else {
        this.discardQueuedMessage(sessionId, member);
        if (!active.persisting || active.persistingClientId !== member.clientId) {
          state.recentEnqueuedClientIds = state.recentEnqueuedClientIds.filter(
            (id) => id !== member.clientId,
          );
          this.rememberQueueWithdrawal(state, member.clientId);
        }
      }
    }
    if (restored.length === 0) return;
    this.restoreBatchRows(state, restored, active.queueOrderAtPickup);
    if (active.stopPauseResumeEpoch === state.queueResumeEpoch) {
      state.queuePaused = true;
      state.queuePausedByRestore = false;
    }
  }

  private releaseAbortLockAndDrain(
    sessionId: string,
    reason: string,
    opts?: { clearActiveTurn?: boolean; preserveAbortBoundaryToken?: boolean },
  ): void {
    const state = this.getState(sessionId);
    if (opts?.clearActiveTurn) {
      const stopped = state.activeTurn;
      const canDeferUnpersistedStopSettle = Boolean(
        (reason === 'abort-idle-reconciled' || reason === 'abort-promise') &&
          stopped &&
          stopped.stoppedByUser === true &&
          !isActiveTurnDispatched(stopped) &&
          !stopped.persisted &&
          stopped.item !== null &&
          stopped.item.autoResume !== true &&
          !(stopped.stopPreservedQueue === true && isSchedulerOriginItem(stopped.item)),
      );
      const settleUnpersistedStoppedImmediately = Boolean(
        reason === 'abort-idle-reconciled' &&
          canDeferUnpersistedStopSettle &&
          stopped &&
          !stopped.stopFailed &&
          !stopped.persisting &&
          stopped.vendorTurnGeneration === null,
      );
      if (stopped?.stoppedByUser && !stopped.stopFailed) {
        this.deps.onStoppedTurnRelease?.(sessionId);
        const instanceId = stopped.dispatchedInstanceId
          ?? readSessionInstanceId(this.deps.getTurnSessionIdentity?.(sessionId));
        if (stopped.vendorTurnGeneration !== null && instanceId) {
          state.settledStop = { instanceId, generation: stopped.vendorTurnGeneration };
        }
      }
      state.activeTurn = null;
      if (settleUnpersistedStoppedImmediately && stopped?.item) {
        this.settleUnpersistedStoppedActiveTurn(sessionId, state, stopped, stopped.item);
      } else if (canDeferUnpersistedStopSettle && stopped) {
        stopped.settleUnpersistedOnStop = state;
      }
    }
    if (!state.queueAbortPending && !opts?.clearActiveTurn) return;
    state.queueAbortPending = false;
    if (!opts?.preserveAbortBoundaryToken) {
      this.clearAbortReconcileRetry(state);
      state.abortBoundaryToken = null;
    }
    this.emit(sessionId);
    this.scheduleDrain(sessionId, reason);
  }

  private invalidateAbortBoundaryForNewTurn(state: SessionInputState): void {
    this.clearAbortReconcileRetry(state);
    state.abortBoundaryToken = null;
    state.lastStopPreservedQueue = false;
    state.lastStopPauseQueue = false;
    state.retractedSteerUuids.clear();
  }

  private recordAcceptedSteer(
    state: SessionInputState,
    messageUuid: string,
    item: AgentInputQueuedMessage,
    generation: number,
    clearBoundaryMs: number | null,
    vendorTurnGeneration: number | null,
  ): void {
    if (isHostGeneratedSteerItem(item)) return;
    state.acceptedSteersByUuid.set(messageUuid, {
      item,
      generation,
      clearBoundaryMs,
      vendorTurnGeneration,
      messageUuid,
    });
    while (state.acceptedSteersByUuid.size > 32) {
      const oldestKey = state.acceptedSteersByUuid.keys().next().value;
      if (oldestKey === undefined) break;
      state.acceptedSteersByUuid.delete(oldestKey);
    }
  }

  private maybeRequeueDirectSteerCancelledByStop(
    sessionId: string,
    state: SessionInputState,
    item: AgentInputQueuedMessage,
    steerGeneration: number,
    steerClearBoundaryMs: number | null,
    steerRequestToken: symbol,
    opts: Parameters<AgentInputCoordinator['steer']>[2] & { controlInput?: { fromQueue: boolean } } | undefined,
    steersStoredQueueItem: boolean,
  ): boolean {
    if (
      steersStoredQueueItem ||
      opts?.controlInput !== undefined ||
      opts?.fallbackToTurn === false ||
      isHostGeneratedSteerItem(item)
    ) {
      return false;
    }
    if (
      state.generation !== steerGeneration ||
      state.clearBoundaryMs !== steerClearBoundaryMs ||
      !state.lastStopPreservedQueue ||
      !this.isLatestSteerRequest(sessionId, item.clientId, steerRequestToken)
    ) {
      return false;
    }
    this.prependQueueHeadIfMissing(state, item);
    if (state.lastStopPauseQueue) {
      state.queuePaused = true;
      state.queuePausedByRestore = false;
    }
    return true;
  }

  private reconcileAbortBoundary(
    sessionId: string,
    state: SessionInputState,
    abortBoundaryGeneration: number,
    abortBoundaryToken: symbol,
    source: string,
  ): void {
    const current = this.states.get(sessionId);
    if (
      current !== state ||
      current.generation !== abortBoundaryGeneration ||
      current.abortBoundaryToken !== abortBoundaryToken
    ) {
      return;
    }

    let reconciledIdle = false;
    try {
      reconciledIdle = this.deps.reconcileTurnIdle?.(sessionId) === true;
    } catch (err) {
      log.warn('reconcileTurnIdle after abort failed', {
        sessionId,
        source,
        error: errorMessage(err),
      });
    }
    if (reconciledIdle) {
      this.releaseAbortLockAndDrain(sessionId, 'abort-idle-reconciled', { clearActiveTurn: true });
      return;
    }

    let agentKind: AgentInputCreateOpts['agentKind'] | null = null;
    try {
      agentKind = this.deps.getAgentKind(sessionId);
    } catch (err) {
      log.warn('agent kind lookup failed during abort reconciliation', {
        sessionId,
        source,
        error: errorMessage(err),
      });
    }

    let liveTurnRunning = true;
    try {
      liveTurnRunning = this.deps.isTurnRunning(sessionId);
    } catch (err) {
      log.warn('live turn-state lookup failed during abort reconciliation', {
        sessionId,
        source,
        error: errorMessage(err),
      });
    }

    const shouldRetry = current.queueAbortPending || liveTurnRunning;
    if (agentKind === 'claude-code' && (current.queueAbortPending || current.activeTurn !== null)) {
      this.releaseAbortLockAndDrain(sessionId, 'abort-promise', {
        clearActiveTurn: true,
        preserveAbortBoundaryToken: shouldRetry,
      });
    }
    if (shouldRetry) {
      this.scheduleAbortReconcileRetry(
        sessionId,
        current,
        abortBoundaryGeneration,
        abortBoundaryToken,
      );
    } else if (!current.queueAbortPending && current.activeTurn === null) {
      current.abortBoundaryToken = null;
    }
  }

  private scheduleAbortReconcileRetry(
    sessionId: string,
    state: SessionInputState,
    abortBoundaryGeneration: number,
    abortBoundaryToken: symbol,
  ): void {
    if (state.abortReconcileRetryTimer) return;
    state.abortReconcileRetryTimer = setTimeout(() => {
      const current = this.states.get(sessionId);
      if (current === state) current.abortReconcileRetryTimer = null;
      if (
        current !== state ||
        current.generation !== abortBoundaryGeneration ||
        current.abortBoundaryToken !== abortBoundaryToken
      ) {
        return;
      }
      this.reconcileAbortBoundary(
        sessionId,
        current,
        abortBoundaryGeneration,
        abortBoundaryToken,
        'abort-retry',
      );
    }, SESSION_RUNNING_RETRY_DELAY_MS);
  }

  private clearAbortReconcileRetry(state: SessionInputState): void {
    if (state.abortReconcileRetryTimer) {
      clearTimeout(state.abortReconcileRetryTimer);
    }
    state.abortReconcileRetryTimer = null;
  }

  private registerSteerAbortController(
    sessionId: string,
    clientId: string,
    controller: AbortController,
  ): void {
    let byClientId = this.steerAbortControllers.get(sessionId);
    if (!byClientId) {
      byClientId = new Map<string, AbortController>();
      this.steerAbortControllers.set(sessionId, byClientId);
    }
    byClientId.set(clientId, controller);
  }

  private clearSteerAbortController(
    sessionId: string,
    clientId: string,
    expectedController?: AbortController,
  ): void {
    const byClientId = this.steerAbortControllers.get(sessionId);
    if (!byClientId) return;
    if (expectedController && byClientId.get(clientId) !== expectedController) return;
    byClientId.delete(clientId);
    if (byClientId.size === 0) this.steerAbortControllers.delete(sessionId);
  }

  private abortSteerTransactions(sessionId: string): void {
    const byClientId = this.steerAbortControllers.get(sessionId);
    if (!byClientId) return;
    for (const controller of byClientId.values()) controller.abort();
    this.steerAbortControllers.delete(sessionId);
  }

  private beginSteerRequest(sessionId: string, clientId: string): symbol {
    const token = Symbol('agent-input-steer-request');
    let byClientId = this.steerRequestLineages.get(sessionId);
    if (!byClientId) {
      byClientId = new Map();
      this.steerRequestLineages.set(sessionId, byClientId);
    }
    const existing = byClientId.get(clientId);
    if (existing) {
      existing.latestToken = token;
      existing.unsettledTokens.add(token);
    } else {
      byClientId.set(clientId, { latestToken: token, unsettledTokens: new Set([token]) });
    }
    return token;
  }

  private isLatestSteerRequest(sessionId: string, clientId: string, token: symbol): boolean {
    return this.steerRequestLineages.get(sessionId)?.get(clientId)?.latestToken === token;
  }

  private settleSteerRequest(sessionId: string, clientId: string, token: symbol): void {
    const byClientId = this.steerRequestLineages.get(sessionId);
    const lineage = byClientId?.get(clientId);
    if (!byClientId || !lineage) return;
    lineage.unsettledTokens.delete(token);
    if (lineage.unsettledTokens.size > 0) return;
    byClientId.delete(clientId);
    if (byClientId.size === 0) this.steerRequestLineages.delete(sessionId);
  }

  getLastUserActionAt(sessionId: string): number | null {
    return this.states.get(sessionId)?.lastUserActionAt ?? null;
  }

  private noteUserAction(sessionId: string, preserveReconnect = false): void {
    const state = this.getState(sessionId);
    state.lastUserActionAt = Date.now();
    if (!preserveReconnect) state.activeTurn?.reconnectRecovery?.abort();
    state.providerContinuationCandidate = undefined;
    this.deps.onUserAction?.(sessionId);
  }

  private recordPersistedSteerSend(sessionId: string, opts: SteerOptions | undefined): void {
    if (opts?.touchUserSend) this.touchUserSend(sessionId);
    else if (opts?.controlInput?.touchUserSend) this.writeUserSendTimestamp(sessionId);
  }

  private touchUserSend(sessionId: string, atMs?: number, preserveReconnect = false): void {
    this.noteUserAction(sessionId, preserveReconnect);
    this.writeUserSendTimestamp(sessionId, atMs);
  }

  private writeUserSendTimestamp(sessionId: string, atMs?: number): void {
    void this.deps.touchUserSend(sessionId, atMs).catch((err) => {
      log.warn('touchUserSend failed', { sessionId, error: errorMessage(err) });
    });
  }

  private isOwnerTakeoverInput(item: AgentInputQueuedMessage): boolean {
    return !isAutomaticOriginItem(item)
      && !item.autoResume
      && !item.clientId.startsWith('plugin-task:')
      && isOwnerOwnMessage({ ...item, appMessageGuard: queuedAppMessageGuard(item) })
      && !getDeviceLinkInvokeContext()?.sharedTask;
  }

  private clearTurnRecoveryForNewInput(state: SessionInputState, revokeOwnerFailover = false): void {
    state.autoResumePending = null;
    state.autoResumeAttemptToken = null;
    markPendingTerminalSupersededByUser(state.activeTurn);
    this.abandonActiveTurnRecoveryForUserAction(state, revokeOwnerFailover);
    this.clearErrorUnlessQueueHeadBlocked(state);
  }

  private clearErrorUnlessQueueHeadBlocked(
    state: SessionInputState,
    explicitClientId?: string,
  ): void {
    if (state.recovery?.kind === 'queue-head' && state.recovery.clientId !== explicitClientId) {
      return;
    }
    if (state.recovery?.kind === 'active-turn') {
      return;
    }
    state.error = null;
    clearErrorProjectionSignals(state);
    state.stickyError = null;
    state.recovery = null;
  }

  private abandonActiveTurnRecoveryForUserAction(state: SessionInputState, revokeOwnerFailover = false): void {
    if (revokeOwnerFailover) this.revokeOwnerManualCompanionFailover(state);
    if (state.recovery?.kind !== 'active-turn') return;
    this.ownerManualCompanionFailoverItems.delete(state.recovery.item);
    state.workerRecoveryAbandonment += 1;
    state.error = null;
    clearErrorProjectionSignals(state);
    state.stickyError = null;
    state.usageLimitWait = null;
    state.networkRecoveryWait = null;
    state.providerGroupSwitchHold = null;
    state.recovery = null;
  }

  private hasMatchingWorkerRecovery(
    state: SessionInputState,
    source: NonNullable<ActiveTurn['workerRecoverySource']>,
  ): boolean {
    if (source.recoveryAbandonment !== state.workerRecoveryAbandonment) return false;
    if (
      state.recovery?.kind === 'active-turn' &&
      state.recovery.item.clientId === source.item.clientId &&
      isContinuationOnlyAutoResumeReason(state.autoResumePending?.reason)
    ) return true;
    return state.autoResumeAttemptToken !== null &&
      Array.from(this.pendingAutoResumeRecoveries.values()).some((pending) =>
        pending.stateRef === state && pending.attemptToken === state.autoResumeAttemptToken &&
        pending.recovery.item.clientId === source.item.clientId &&
        isContinuationOnlyAutoResumeReason(pending.autoResumeInfo?.reason),
      );
  }

  private removePendingCompactWaitClientId(state: SessionInputState, clientId: string): void {
    state.pendingCompacts = state.pendingCompacts.map((entry) => ({
      ...entry,
      waitForClientIds: entry.waitForClientIds.filter((id) => id !== clientId),
    }));
  }

  private prependPendingCompactWaitClientId(state: SessionInputState, clientId: string): void {
    state.pendingCompacts = state.pendingCompacts.map((entry) => ({
      ...entry,
      waitForClientIds: entry.waitForClientIds.includes(clientId)
        ? entry.waitForClientIds
        : [clientId, ...entry.waitForClientIds],
    }));
  }

  private movePendingCompactWaitClientIdToFront(state: SessionInputState, clientId: string): void {
    state.pendingCompacts = state.pendingCompacts.map((entry) => ({
      ...entry,
      waitForClientIds: [clientId, ...entry.waitForClientIds.filter((id) => id !== clientId)],
    }));
  }

  private recoverPersistedSchedulerPreparation(
    sessionId: string,
    state: SessionInputState,
    active: ActiveTurn,
    item: AgentInputQueuedMessage,
    message: string,
    outcome: unknown,
  ): boolean {
    if (item.origin?.kind !== 'scheduler' || !item.origin.runId
      || active.dispatchLifecycle !== 'awaiting-dispatch-hooks'
      || active.schedulerAccepted
      || state.queueAbortPending || state.autoResumePending) return false;
    const failure = outcome as { code?: unknown; reason?: unknown } | null;
    if (isTurnDispatchUnconfirmedError(outcome) || failure?.code === 'PRECONDITION_FAILED'
      || failure?.reason === 'cancelled-before-dispatch'
      || message.startsWith('[SEND_CANCELLED_BEFORE_DISPATCH]')) return false;
    const signals = outcome instanceof SnapshotOperationDeadlineError
      ? { reason: 'scheduler-snapshot-preparation' } : undefined;
    if (!this.isResumableTurnErrorCandidate(sessionId, message, signals, item)) return false;
    this.setActiveTurnRecovery(state, item, { allowSchedulerAutoResume: true });
    const takeover = this.notifyResumableTurnError(sessionId, item, message, signals, false);
    if (!takeover) {
      this.setActiveTurnRecovery(state, item, { persistedFailure: true });
      return false;
    }
    state.error = null;
    state.autoResumePending = takeover;
    state.autoResumeAttemptToken = takeover.sessionTotal;
    return true;
  }

  private recoverPersistedUndispatchedStartupFailure(
    sessionId: string,
    state: SessionInputState,
    item: AgentInputQueuedMessage,
    message: string,
    outcome: unknown,
    blocked: boolean,
    hostSendCode?: string,
  ): boolean {
    if (
      blocked ||
      state.queueAbortPending ||
      state.autoResumePending ||
      item.orcaReportDelivery ||
      state.recovery?.kind !== 'active-turn' ||
      isTurnDispatchUnconfirmedError(outcome)
    ) {
      return false;
    }
    const failure = outcome as { code?: unknown; reason?: unknown } | null;
    if (
      failure?.code === 'PRECONDITION_FAILED' ||
      failure?.reason === 'cancelled-before-dispatch' ||
      message.startsWith('[SEND_CANCELLED_BEFORE_DISPATCH]')
    ) {
      return false;
    }
    const signals = { reason: hostSendCode || 'LAZY_CREATE_FAILED' };
    if (!this.isResumableTurnErrorCandidate(sessionId, message, signals, item)) return false;
    const takeover = this.notifyResumableTurnError(sessionId, item, message, signals, false);
    if (!takeover) return false;
    state.error = null;
    state.autoResumePending = takeover;
    state.autoResumeAttemptToken = takeover.sessionTotal;
    return true;
  }

  private holdUndeliveredForProviderGroup(
    sessionId: string,
    state: SessionInputState,
    item: AgentInputQueuedMessage,
    message: string,
  ): boolean {
    if (item.orcaReportDelivery || item.sourcePlugin || item.botTaskCoordination
      || isBotGroupClientId(item.clientId) || isOrcaPeerDeliveryItem(item)
      || !isRemoteLocationUnavailableError({ message })
      || !this.isSmartRoutedTurn(sessionId, item)) return false;
    this.holdForProviderGroupSwitch(sessionId, state, item, message);
    return state.providerGroupSwitchHold !== null;
  }

  private forgetUndeliveredRecovery(item: AgentInputQueuedMessage): void {
    const recovery = this.pendingAutoResumeRecoveries.get(item.clientId)?.recovery;
    if (!recovery) return;
    this.undeliveredActiveTurnRecoveries.delete(recovery);
    this.undispatchedQueueHeadRecoveries.delete(recovery);
  }

  private isSmartRoutedTurn(sessionId: string, item: AgentInputQueuedMessage): boolean {
    try {
      return this.deps.isSmartRoutedTurn?.(sessionId, item) === true;
    } catch (err) {
      log.warn('isSmartRoutedTurn failed', { sessionId, error: errorMessage(err) });
      return false;
    }
  }

  private mayWaitForSharedProvider(
    sessionId: string,
    state: SessionInputState,
    item: AgentInputQueuedMessage,
  ): boolean {
    const recovery = state.recovery;
    return recovery !== null
      && (this.undispatchedQueueHeadRecoveries.has(recovery) || this.undeliveredActiveTurnRecoveries.has(recovery))
      && this.isSmartRoutedTurn(sessionId, item);
  }

  private setActiveTurnRecovery(
    state: SessionInputState,
    item: AgentInputQueuedMessage | null | undefined,
    opts?: {
      allowSchedulerAutoResume?: boolean;
      persistedFailure?: boolean;
      undispatched?: true;
      failure?: InterruptedTurnErrorSignals;
    },
  ): 'kept' | 'dropped-scheduler' | 'no-item' {
    state.errorCanContinue = false;
    if (!item) {
      state.recovery = null;
      return 'no-item';
    }
    if (isSchedulerManagedInput(item) && !opts?.allowSchedulerAutoResume) {
      state.recovery = null;
      state.errorCanContinue = opts?.persistedFailure === true;
      return 'dropped-scheduler';
    }
    state.recovery = { kind: 'active-turn', item };
    if (opts?.undispatched) this.undispatchedActiveTurnRecoveries.add(state.recovery);
    if (opts?.failure) {
      const failureKind = isSafetyRefusalTurnFailure(opts.failure.message, opts.failure)
        ? null : classifyChildTaskTerminalFailure(opts.failure);
      this.childTaskRecoveryFailureKinds.set(state.recovery, failureKind);
    }
    return 'kept';
  }

  private recordAcpTransientFailure(
    sessionId: string,
    item: AgentInputQueuedMessage | null | undefined,
    failure: InterruptedTurnErrorSignals | undefined,
    recovery: AgentInputRecovery,
  ): void {
    if (!failure) return;
    const enrichedFailure: InterruptedTurnErrorSignals = {
      ...failure,
      providerId: failure.providerId ?? item?.createOpts.providerId,
    };
    if (isAcpUnreadableMediaError(enrichedFailure)) {
      const runtimeSession = this.deps.getTurnSessionIdentity?.(sessionId) ?? null;
      if (runtimeSession) this.poisonedAcpRuntimeSessions.add(runtimeSession);
      if (recovery) {
        this.acpTransientRebuildRecoveries.set(recovery, { runtimeSession });
        this.acpUnreadableMediaRecoveries.add(recovery);
      }
      return;
    }
    const reason = autoResumeReasonForSignals(enrichedFailure);
    const isCatalogError = reason === ACP_TRANSIENT_MODEL_CATALOG_AUTO_RESUME_REASON;
    const isPoisonedAcpError =
      isCatalogError || reason === ACP_TRANSIENT_EXECUTOR_STEP_AUTO_RESUME_REASON;
    const validTransientFailure = isPoisonedAcpError
      ? isInterruptedTurnError({ ...enrichedFailure, hasRecoverableSessionContext: true })
      : isInterruptedTurnError(enrichedFailure);
    if (!validTransientFailure || acpTransientRebuildMaxAttemptsForReason(reason) === undefined) {
      if (recovery) this.acpTransientRebuildRecoveries.set(recovery, { runtimeSession: null, excluded: true });
      return;
    }
    const runtimeSession = this.deps.getTurnSessionIdentity?.(sessionId) ?? null;
    if (runtimeSession && isPoisonedAcpError) {
      this.poisonedAcpRuntimeSessions.add(runtimeSession);
    }
    if (!recovery) return;
    const hasResumeSessionId =
      typeof item?.createOpts.resumeSessionId === 'string' &&
      item.createOpts.resumeSessionId.length > 0;
    const priorFreshCatalogReplay =
      item?.autoResume === true &&
      item.originalSyntheticTrigger !== 'continue' &&
      item.autoResumeInfo?.reason === ACP_TRANSIENT_MODEL_CATALOG_AUTO_RESUME_REASON;
    const freshFirstBeatCatalog =
      isCatalogError &&
      ((enrichedFailure.hasRecoverableSessionContext === false && !hasResumeSessionId) ||
        priorFreshCatalogReplay);
    this.acpTransientRebuildRecoveries.set(recovery, {
      runtimeSession,
      ...(freshFirstBeatCatalog ? { freshFirstBeatCatalog: true as const } : {}),
    });
  }

  private shouldRetryCodexSharedAuthLink(
    sessionId: string,
    state: SessionInputState,
    item: AgentInputQueuedMessage | null | undefined,
  ): boolean {
    const hadSharedLinkError =
      this.codexSharedLinkErrorSessions.has(state)
      || isCodexSharedAuthLinkUnavailableError(state.error ?? state.stickyError ?? '');
    if (!hadSharedLinkError) return false;
    const opts = item?.createOpts;
    if (opts) {
      return opts.agentKind === 'codex' && !opts.agentDeviceId && !opts.remoteHostId;
    }
    return this.deps.getAgentKind(sessionId) === 'codex';
  }

  private shouldCloseRuntimeForManualRetry(
    sessionId: string,
    state: SessionInputState,
    recovery: NonNullable<AgentInputRecovery>,
  ): boolean {
    const currentRuntime = this.deps.getTurnSessionIdentity?.(sessionId) ?? null;
    if (currentRuntime && this.poisonedAcpRuntimeSessions.has(currentRuntime)) return true;
    const recorded = this.acpTransientRebuildRecoveries.get(recovery);
    if (recorded) {
      if (recorded.excluded === true) return false;
      if (recorded.runtimeSession !== null && this.deps.getTurnSessionIdentity) {
        return currentRuntime === recorded.runtimeSession;
      }
      return true;
    }
    const providerId =
      recovery.kind === 'active-turn'
        ? recovery.item.createOpts.providerId
        : state.pendingQueue.find((item) => item.clientId === recovery.clientId)?.createOpts.providerId;
    const observed = this.deps.getObservedCurrentTurnTerminal?.(sessionId);
    const observedError = observed?.kind === 'error' ? observed : undefined;
    const fallbackSignals: InterruptedTurnErrorSignals = {
      reason: state.errorReason ?? undefined,
      message: state.error ?? undefined,
      providerId,
      ...(observedError?.sdkError ? { sdkError: observedError.sdkError } : {}),
      ...(typeof observedError?.errorStatus === 'number' ? { errorStatus: observedError.errorStatus } : {}),
    };
    return isAcpUnreadableMediaError(fallbackSignals) || (
      isInterruptedTurnError(fallbackSignals) &&
      acpTransientRebuildMaxAttemptsForReason(autoResumeReasonForSignals(fallbackSignals)) !== undefined
    );
  }

  private isProviderGroupPreferredError(
    sessionId: string,
    item: AgentInputQueuedMessage,
    message?: string,
    signals?: Omit<InterruptedTurnErrorSignals, 'message'>,
  ): boolean {
    const cause = this.getProviderGroupSwitchCandidate(sessionId, item, message, signals, false);
    return cause === 'overload' || cause === 'usage-limit'
      || (signals?.reason === 'remote_agent_restarted' && cause !== null);
  }

  private notifyResumableTurnError(
    sessionId: string,
    item: AgentInputQueuedMessage,
    message?: string,
    signals?: Omit<InterruptedTurnErrorSignals, 'message'>,
    preferProviderGroup = true,
  ): AutoResumeInfo | null {
    if (this.deps.shouldHoldTurnForSleep?.(sessionId, item, { ...signals, message })) return null;
    if (this.providerGroupOnlyDirectInputs.has(item)) return null;
    if (signals?.reason === 'codex_reconnect_stalled') {
      const recovery = this.states.get(sessionId)?.recovery;
      if (recovery?.kind === 'active-turn' && recovery.item === item) {
        this.reconnectRecoveryNotes.set(recovery, codexReconnectRecoveryNote(signals));
      }
    }
    if (!this.deps.onResumableTurnError) return null;
    if (preferProviderGroup && this.isProviderGroupPreferredError(sessionId, item, message, signals)) {
      return null;
    }
    try {
      const recovery = this.states.get(sessionId)?.recovery;
      const hookSignals: InterruptedTurnErrorSignals = { ...signals, message };
      if (signals) retainRecoveryStop(signals, hookSignals);
      if (signals?.reason === 'codex_reconnect_stalled' && recovery) {
        this.reconnectRecoveries.set(recovery, 'accepted');
        hookSignals.recordReconnectHandoff = handoff => {
          this.reconnectRecoveries.set(recovery, handoff);
          signals.recordReconnectHandoff?.(handoff);
        };
      }
      return this.deps.onResumableTurnError(sessionId, hookSignals, item) ?? null;
    } catch (err) {
      log.warn('onResumableTurnError failed', { sessionId, error: errorMessage(err) });
      return null;
    }
  }

  isAutoResumePending(sessionId: string): boolean {
    const state = this.states.get(sessionId);
    return state?.autoResumePending != null || this.isSleepRecoveryPending(sessionId);
  }

  isSleepRecoveryPending(sessionId: string, token?: number): boolean {
    const state = this.states.get(sessionId);
    return state?.networkRecoveryWait?.sleepHeld === true && isNetworkRecoveryCandidateCurrent(state, token);
  }

  markSharedReconnectPending(sessionId: string, clientId: string): void {
    const item = this.states.get(sessionId)?.activeTurn?.item;
    this.sharedReconnectClaims.set(sessionId, {
      clientId,
      ...(item?.clientId === clientId && item.origin?.kind === 'scheduler' ? { runId: item.origin.runId } : {}),
    });
  }

  clearSharedReconnectPending(sessionId: string, clientId: string): void {
    if (this.sharedReconnectClaims.get(sessionId)?.clientId === clientId) {
      this.sharedReconnectClaims.delete(sessionId);
      this.scheduleDrain(sessionId, 'shared-reconnect-finished');
    }
  }

  isSharedReconnectPending(sessionId: string, runId?: string): boolean {
    const claim = this.sharedReconnectClaims.get(sessionId);
    return claim !== undefined && (runId === undefined || claim.runId === runId);
  }

  getAutoResumeAttemptToken(sessionId: string): number | null {
    return this.getState(sessionId).autoResumeAttemptToken;
  }

  isContinuationOnlyAutoResume(sessionId: string): boolean {
    const state = this.states.get(sessionId);
    if (!state) return false;
    if (isContinuationOnlyAutoResumeReason(state.autoResumePending?.reason)) return true;
    const activeItem =
      state.activeTurn?.item && !isActiveTurnDispatched(state.activeTurn)
        ? state.activeTurn.item
        : null;
    const items = activeItem ? [activeItem, ...state.pendingQueue] : state.pendingQueue;
    return items.some(
      (item) =>
        item.autoResume === true &&
        isContinuationOnlyAutoResumeReason(item.autoResumeInfo?.reason),
    );
  }

  private isInMemoryAutoResumeItem(item: AgentInputQueuedMessage | null | undefined): boolean {
    if (!item?.autoResume) return false;
    const reason = item.autoResumeInfo?.reason;
    return (
      reason !== USAGE_LIMIT_RESET_AUTO_RESUME_REASON &&
      reason !== NETWORK_RECOVERY_AUTO_RESUME_REASON
    );
  }

  activeTurnRecoveryOwner(sessionId: string, onRejected?: (reason: string) => void): SuppressedTurnErrorOwner | null {
    const state = this.states.get(sessionId);
    const active = state?.activeTurn;
    if (!active?.item || !isActiveTurnDispatched(active)) {
      onRejected?.('no-dispatched-turn');
      return null;
    }
    const reason = active.item.sharedTaskAuthor ? 'inbound-shared-turn'
      : isRemoteRunEndedContinuationPrompt(active.item.text) ? 'continuation-already-used'
        : hasPendingUserInput(state) ? 'pending-user-input'
          : undefined;
    if (reason) {
      onRejected?.(reason);
      return null;
    }
    return { generation: active.generation, clientId: active.item.clientId };
  }

  isUnclaimedRemoteTurn(sessionId: string): boolean {
    const state = this.states.get(sessionId);
    if (state?.activeTurn || hasPendingUserInput(state)
      || state?.queueInteractionLocks.includes('execution-pause')) return false;
    return !this.rememberedDirectInputNeedsIdleQueue(sessionId, state);
  }

  private rememberedDirectInputNeedsIdleQueue(sessionId: string, state: SessionInputState | undefined): boolean {
    const runtime = this.deps.getTurnSessionIdentity?.(sessionId);
    const hasRememberedDirectInput = Boolean(runtime && this.directInputReceipts.has(runtime));
    return hasRememberedDirectInput
      && Boolean(state?.pendingQueue.length || state?.recovery || state?.queuePaused || state?.queueAbortPending);
  }

  remoteReadSchedulerOrigin(sessionId: string, owner: SuppressedTurnErrorOwner): AgentInputQueuedMessage['origin'] {
    if (!this.isCurrentTurnRecoveryOwner(sessionId, owner)) return undefined;
    const item = this.states.get(sessionId)?.activeTurn?.item;
    return item ? item.origin ?? this.quotaScheduleOrigins.get(item) : undefined;
  }

  isCurrentTurnRecoveryOwner(sessionId: string, owner: SuppressedTurnErrorOwner): boolean {
    const current = this.activeTurnRecoveryOwner(sessionId);
    return current?.generation === owner.generation && current.clientId === owner.clientId;
  }

  hasActiveDispatchedTurn(sessionId: string): boolean {
    const active = this.states.get(sessionId)?.activeTurn;
    return Boolean(active && isActiveTurnDispatched(active));
  }

  hasQueuedAutoResume(sessionId: string): boolean {
    const state = this.getState(sessionId);
    if (state.pendingQueue.some((item) => item.autoResume === true)) return true;
    const active = state.activeTurn;
    return Boolean(active?.item?.autoResume && !isActiveTurnDispatched(active));
  }

  hasQueuedInMemoryAutoResume(sessionId: string): boolean {
    const state = this.states.get(sessionId);
    if (!state) return false;
    if (state.pendingQueue.some((item) => this.isInMemoryAutoResumeItem(item))) return true;
    const active = state.activeTurn;
    return Boolean(active && this.isInMemoryAutoResumeItem(active.item) && !isActiveTurnDispatched(active));
  }

  hasInFlightPreSendAutoResume(sessionId: string): boolean {
    const active = this.states.get(sessionId)?.activeTurn;
    return Boolean(
      active?.item?.autoResume === true &&
      active.sendStarted &&
      !isActiveTurnDispatched(active) &&
      active.vendorTurnGeneration === null,
    );
  }

  hasInFlightPreSendInMemoryAutoResume(sessionId: string): boolean {
    const active = this.states.get(sessionId)?.activeTurn;
    return Boolean(
      active &&
      this.isInMemoryAutoResumeItem(active.item) &&
      active.sendStarted &&
      !isActiveTurnDispatched(active) &&
      active.vendorTurnGeneration === null,
    );
  }

  getAutoResumeDeferredOwner(sessionId: string): SuppressedTurnErrorOwner | null {
    const active = this.getState(sessionId).activeTurn;
    if (!active?.item) return null;
    const pending = active.pendingTerminalEvent;
    if (pending?.type !== 'error' || pending.resumableCandidate !== true) {
      return null;
    }
    return { generation: active.generation, clientId: active.item.clientId };
  }

  isAutoResumeAttemptCurrent(sessionId: string, attemptToken: number): boolean {
    return this.getState(sessionId).autoResumeAttemptToken === attemptToken;
  }

  isAutoResumeDeferred(sessionId: string): boolean {
    const pending = this.states.get(sessionId)?.activeTurn?.pendingTerminalEvent;
    return pending?.type === 'error' && pending.resumableCandidate === true;
  }

  private isResumableTurnErrorCandidate(
    sessionId: string,
    message?: string,
    signals?: Omit<InterruptedTurnErrorSignals, 'message'>,
    item?: AgentInputQueuedMessage | null,
  ): boolean {
    if (item && this.deps.shouldHoldTurnForSleep?.(sessionId, item, { ...signals, message })) return true;
    if (!this.deps.isResumableTurnErrorCandidate) return false;
    try {
      return this.deps.isResumableTurnErrorCandidate(
        { ...(signals ?? {}), message },
        item,
      ) === true;
    } catch (err) {
      log.warn('isResumableTurnErrorCandidate failed', { sessionId, error: errorMessage(err) });
      return false;
    }
  }

  private discardOnStaleActiveTurn(
    sessionId: string,
    active: ActiveTurn,
    dispatchAccepted = false,
    options?: { cancelledBeforeDispatch?: boolean },
  ): boolean {
    if (this.isActiveTurnCurrent(sessionId, active)) return false;
    if (active.item?.autoResume) {
      if (dispatchAccepted) {
        this.commitAutoResumeDispatch(sessionId, active.item);
        this.removeQueuedAutoResumeDuplicate(sessionId, active.item);
      } else if (!this.hasQueuedAutoResume(sessionId)) {
        this.discardAutoResumeBeforeDispatch(sessionId, active.item);
      }
    } else if (
      !dispatchAccepted &&
      options?.cancelledBeforeDispatch === true &&
      active.settleUnpersistedOnStop &&
      !active.unpersistedStoppedSettled &&
      !active.persisted &&
      !active.persisting &&
      !active.batchPersistedClientIds?.size &&
      active.item
    ) {
      const latest = this.states.get(sessionId);
      if (
        latest &&
        latest === active.settleUnpersistedOnStop &&
        latest.generation === active.generation
      ) {
        this.settleUnpersistedStoppedActiveTurn(sessionId, latest, active, active.item);
        this.emit(sessionId);
        if (latest.abortBoundaryToken === null) {
          this.scheduleDrain(sessionId, 'stopped-unpersisted-cancelled');
        }
        this.deps.onQueueEmptied?.(sessionId);
      }
    }
    this.discardDeferredResumableCandidate(sessionId, active, { surfaceError: false });
    return true;
  }

  private discardDeferredResumableCandidate(
    sessionId: string,
    active: ActiveTurn,
    options: { surfaceError: boolean } = { surfaceError: true },
  ): void {
    const pending = active.pendingTerminalEvent;
    if (pending?.type !== 'error' || pending.resumableCandidate !== true) return;
    const owner = active.item
      ? { generation: active.generation, clientId: active.item.clientId }
      : null;
    active.pendingTerminalEvent = null;
    if (owner) this.notifyResumableTurnErrorDiscarded(sessionId, { ...options, owner });
  }

  private notifyResumableTurnErrorDiscarded(
    sessionId: string,
    options: {
      surfaceError: boolean;
      owner: SuppressedTurnErrorOwner;
      reconnectHandoff?: ReconnectHandoff;
      providerGroupSwitchHoldId?: number;
    },
  ): void {
    try {
      this.deps.onResumableTurnErrorDiscarded?.(sessionId, options);
    } catch (err) {
      log.warn('onResumableTurnErrorDiscarded failed', { sessionId, error: errorMessage(err) });
    }
  }

  private willNotifyUsageLimitedTurnError(
    state: SessionInputState,
    item: AgentInputQueuedMessage,
    beforeDispatch = false,
  ): boolean {
    return Boolean(
      this.deps.onUsageLimitedTurnError &&
        (!isSchedulerManagedInput(item) || Boolean(item.origin?.kind === 'scheduler' && item.origin.runId)) &&
        (state.recovery?.kind === 'active-turn' || (beforeDispatch && state.recovery?.kind === 'queue-head')) &&
        state.error !== null,
    );
  }

  resumeModelGroupQuotaWait(sessionId: string, item: AgentInputQueuedMessage, signals: InterruptedTurnErrorSignals): void {
    const state = this.states.get(sessionId);
    if (!state) return;
    const kind = state.recovery?.kind;
    const recoveryClientId = state.recovery?.kind === 'active-turn'
      ? state.recovery.item.clientId
      : state.recovery?.kind === 'queue-head'
        ? state.recovery.clientId
        : undefined;
    if ((kind !== 'active-turn' && kind !== 'queue-head') || recoveryClientId !== item.clientId ||
        state.activeTurn || isUsageLimitCandidateCurrent(state) || this.isExecutionPaused(sessionId)) return;
    this.notifyUsageLimitedTurnError(sessionId, item, signals.message, signals, kind === 'queue-head');
  }

  resumeModelGroupNetworkWait(
    sessionId: string,
    item: AgentInputQueuedMessage,
    signals: NetworkRecoveryErrorSignals,
  ): void {
    const state = this.states.get(sessionId);
    if (!state) return;
    const kind = state.recovery?.kind;
    const recoveryClientId = state.recovery?.kind === 'active-turn'
      ? state.recovery.item.clientId
      : state.recovery?.kind === 'queue-head'
        ? state.recovery.clientId
        : undefined;
    if (
      (kind !== 'active-turn' && kind !== 'queue-head') ||
      recoveryClientId !== item.clientId ||
      state.activeTurn ||
      isUsageLimitCandidateCurrent(state) ||
      isNetworkRecoveryCandidateCurrent(state) ||
      this.isExecutionPaused(sessionId)
    ) {
      return;
    }
    this.notifyNetworkRecoverableError(sessionId, item, signals.message, signals, kind === 'queue-head');
  }

  private willNotifyNetworkRecoverableError(
    state: SessionInputState,
    item: AgentInputQueuedMessage,
    beforeDispatch = false,
  ): boolean {
    return Boolean(
      this.deps.onNetworkRecoverableError &&
        !item.sharedTaskAuthor &&
        !state.autoResumePending &&
        !isUsageLimitCandidateCurrent(state) &&
        !isNetworkRecoveryCandidateCurrent(state) &&
        !isProviderGroupSwitchHoldLive(state) &&
        (!isSchedulerManagedInput(item) || Boolean(item.origin?.kind === 'scheduler' && item.origin.runId)) &&
        (state.recovery?.kind === 'active-turn' || (beforeDispatch && state.recovery?.kind === 'queue-head')) &&
        state.error !== null,
    );
  }

  private tryWaitForEndedRemoteRun(
    sessionId: string,
    state: SessionInputState,
    item: AgentInputQueuedMessage,
    message?: string,
    signals?: Omit<NetworkRecoveryErrorSignals, 'message'>,
  ): boolean {
    if (signals?.reason !== REMOTE_RUN_ENDED_REASON || this.isExecutionPaused(sessionId)
        || isRemoteRunEndedContinuationPrompt(item.text)) return false;
    state.error = message ?? state.error ?? signals.reason;
    this.notifyNetworkRecoverableError(sessionId, item, message, signals);
    if (!isNetworkRecoveryCandidateCurrent(state)) return false;
    this.emit(sessionId);
    return true;
  }

  private tryHoldTurnForSleep(
    sessionId: string,
    state: SessionInputState,
    item: AgentInputQueuedMessage,
    message?: string,
    signals?: Omit<NetworkRecoveryErrorSignals, 'message'>,
    beforeDispatch = false,
    sleepHeld = this.deps.shouldHoldTurnForSleep?.(sessionId, item, { ...signals, message }) === true,
  ): boolean {
    if (this.isExecutionPaused(sessionId) || !sleepHeld) return false;
    state.error = message ?? state.error ?? signals?.reason ?? null;
    if (state.error === null) return false;
    this.notifyNetworkRecoverableError(sessionId, item, message, signals, beforeDispatch, true);
    if (!isNetworkRecoveryCandidateCurrent(state)) return false;
    this.emit(sessionId);
    return true;
  }

  private notifyNetworkRecoverableError(
    sessionId: string,
    item: AgentInputQueuedMessage,
    message?: string,
    signals?: Omit<NetworkRecoveryErrorSignals, 'message'>,
    beforeDispatch = false,
    sleepHeld = this.deps.shouldHoldTurnForSleep?.(sessionId, item, { ...signals, message }) === true,
  ): void {
    const state = this.states.get(sessionId);
    if (!state || !this.willNotifyNetworkRecoverableError(state, item, beforeDispatch)) return;
    const recoverySignals: NetworkRecoveryErrorSignals = {
      ...(signals ?? {}),
      message,
      ...(this.mayWaitForSharedProvider(sessionId, state, item) ? { waitForSharedProvider: true } : {}),
    };
    if (!sleepHeld && classifyNetworkRecoveryReason({ ...recoverySignals, isOffline: true }) === null) return;
    const token = ++this.networkRecoveryWaitSeq;
    state.networkRecoveryWait = {
      expiresAt: null,
      reason: null,
      token,
      recovery: state.recovery!,
      ...(sleepHeld ? { sleepHeld: true } : {}),
    };
    try {
      this.deps.onNetworkRecoverableError!(sessionId, recoverySignals, item, token, ...(sleepHeld ? [true] as const : []));
    } catch (err) {
      log.warn('onNetworkRecoverableError failed', { sessionId, error: errorMessage(err) });
      if (state.networkRecoveryWait?.token === token) state.networkRecoveryWait = null;
    }
  }

  private maybeNotifyNetworkRecoverableAfterAutoResumeDiscard(
    sessionId: string,
    failureMessage: string,
    failureCode?: string,
    failureReason?: string,
  ): void {
    const state = this.states.get(sessionId);
    if (
      !state ||
      state.queueAbortPending ||
      state.activeTurn !== null ||
      state.autoResumePending !== null ||
      isUsageLimitCandidateCurrent(state) ||
      isNetworkRecoveryCandidateCurrent(state) ||
      isProviderGroupSwitchHoldLive(state) ||
      state.error === null ||
      state.recovery?.kind !== 'active-turn'
    ) {
      return;
    }
    this.notifyNetworkRecoverableError(
      sessionId,
      state.recovery.item,
      failureMessage,
      {
        ...(failureCode ? { code: failureCode } : {}),
        ...(failureReason ? { reason: failureReason } : {}),
      },
      false,
    );
  }

  private notifyUsageLimitedTurnError(
    sessionId: string,
    item: AgentInputQueuedMessage,
    message?: string,
    signals?: Omit<InterruptedTurnErrorSignals, 'message'>,
    beforeDispatch = signals?.providerGroupUsageLimit !== undefined,
  ): void {
    const state = this.states.get(sessionId);
    if (!state || !this.willNotifyUsageLimitedTurnError(state, item, beforeDispatch)) return;
    if (!this.directAcpLeadRecoveries.has(state.recovery!) &&
        this.tryHoldTurnForSleep(sessionId, state, item, message, signals, beforeDispatch)) return;
    if (item.autoResumeInfo?.geminiInputRetry && parseGeminiInputRateLimit(message) !== null) {
      state.errorReason = 'gemini-input-retry-exhausted';
      if (!this.releaseProviderGroupSwitchHold(sessionId)) this.emit(sessionId);
      return;
    }
    const token = ++this.usageLimitWaitSeq;
    state.usageLimitWait = {
      resumeAt: null, token, recovery: state.recovery!,
    };
    if (isAccountUsageLimitError({ ...signals, message })) this.accountLimitRecoveries.add(state.recovery!);
    try {
      this.deps.onUsageLimitedTurnError!(sessionId, { ...(signals ?? {}), message }, item, token,
        ...(this.providerGroupOnlyDirectInputs.has(item) ? [true] as const : []));
    } catch (err) {
      log.warn('onUsageLimitedTurnError failed', { sessionId, error: errorMessage(err) });
      this.releaseProviderGroupSwitchHold(sessionId);
    }
  }

  private holdForProviderGroupSwitch(
    sessionId: string,
    state: SessionInputState,
    item: AgentInputQueuedMessage,
    message?: string,
    signals?: Omit<InterruptedTurnErrorSignals, 'message'>,
  ): void {
    state.providerGroupSwitchHold = null;
    if (!this.willNotifyUsageLimitedTurnError(state, item)) return;
    const cause = this.getProviderGroupSwitchCandidate(sessionId, item, message, signals, true);
    if (!cause) return;
    state.providerGroupSwitchHold = {
      id: ++this.providerGroupSwitchHoldSeq,
      recovery: state.recovery!,
      cause,
      info: providerGroupSwitchHoldInfo(cause, message, null),
    };
  }

  private canRecoverDirectWorkerTurn(
    sessionId: string,
    item: AgentInputQueuedMessage,
    message?: string,
    signals?: Omit<InterruptedTurnErrorSignals, 'message'>,
  ): boolean {
    return isUnexpectedWorkerStreamEnd({ ...signals, message })
      || this.isResumableTurnErrorCandidate(sessionId, message, signals, item)
      || this.getProviderGroupSwitchCandidate(sessionId, item, message, signals, false) !== null;
  }

  private getProviderGroupSwitchCandidate(
    sessionId: string,
    item: AgentInputQueuedMessage,
    message?: string,
    signals?: Omit<InterruptedTurnErrorSignals, 'message'>,
    consumeBudget = false,
  ): AutoResumeAgentSwitchCause | null {
    if (this.deps.shouldHoldTurnForSleep?.(sessionId, item, { ...signals, message })) return null;
    if (!this.deps.onUsageLimitedTurnError || ((isSchedulerManagedInput(item) || this.quotaScheduleOrigins.has(item))
      && !isScheduledRestartRecovery(item, signals))) return null;
    try {
      const cause = this.deps.providerGroupSwitchCandidate?.(sessionId, { ...(signals ?? {}), message }, item) ?? null;
      if (!cause) return null;
      if (consumeBudget && this.deps.claimExternalAutomaticRecovery?.(sessionId) === false) return null;
      return cause;
    } catch (err) {
      log.warn('providerGroupSwitchCandidate failed', { sessionId, error: errorMessage(err) });
      return null;
    }
  }

  setProviderGroupSwitchHoldProgress(
    sessionId: string,
    id: number,
    progress: { attempt: number; maxAttempts: number; providerRestarting?: true } | null,
  ): boolean {
    const state = this.states.get(sessionId);
    const hold = state?.providerGroupSwitchHold;
    if (!state || !hold || hold.id !== id || !isProviderGroupSwitchHoldLive(state)) return false;
    hold.info = providerGroupSwitchHoldInfo(hold.cause, hold.info.error, progress);
    this.emit(sessionId);
    return true;
  }

  setProviderGroupSendReconnect(
    sessionId: string,
    progress: { attempt: number; maxAttempts: number; providerRestarting?: true } | 'switching' | null,
  ): void {
    const active = this.states.get(sessionId)?.activeTurn;
    if (!active || active.dispatchLifecycle === 'dispatched') return;
    if (!progress && !active.providerGroupReconnect) return;
    if (progress) {
      active.providerGroupReconnect = providerGroupSwitchHoldInfo(
        'unavailable',
        undefined,
        progress === 'switching' ? null : progress,
      );
    } else {
      delete active.providerGroupReconnect;
    }
    this.emit(sessionId);
  }

  getProviderGroupSwitchHoldId(sessionId: string): number | null {
    const state = this.states.get(sessionId);
    return state && isProviderGroupSwitchHoldLive(state) ? state.providerGroupSwitchHold!.id : null;
  }

  hasProviderGroupSwitchHold(sessionId: string): boolean {
    const state = this.states.get(sessionId);
    return Boolean(state && isProviderGroupSwitchHoldLive(state));
  }

  resumeAfterProviderGroupDeclined(
    sessionId: string,
    token: number,
    signals: InterruptedTurnErrorSignals,
    adoptError: (attemptToken: number) => void,
  ): boolean {
    const state = this.states.get(sessionId);
    if (!state || state.activeTurn || !isUsageLimitCandidateCurrent(state, token) || this.isExecutionPaused(sessionId)) return false;
    const recovery = state.recovery;
    const item = recovery?.kind === 'active-turn' ? recovery.item
      : recovery?.kind === 'queue-head' ? state.pendingQueue.find(queued => queued.clientId === recovery.clientId) : null;
    if (!item) return false;
    this.recordAcpTransientFailure(sessionId, item, signals, recovery);
    if (recovery && isSafetyRefusalTurnFailure(signals.message, signals)) {
      this.safetyRefusalRecoveries.add(recovery);
    }
    const takeover = this.notifyResumableTurnError(sessionId, item, signals.message, signals, false);
    if (!takeover) return false;
    state.autoResumePending = takeover;
    state.autoResumeAttemptToken = takeover.sessionTotal;
    state.usageLimitWait = null;
    state.providerGroupSwitchHold = null;
    state.error = null;
    clearErrorProjectionSignals(state);
    adoptError(takeover.sessionTotal);
    this.emit(sessionId);
    return true;
  }

  releaseProviderGroupSwitchHold(sessionId: string, id?: number): boolean {
    const state = this.states.get(sessionId);
    const hold = state?.providerGroupSwitchHold;
    if (!state || !hold || (id !== undefined && hold.id !== id)) return false;
    const live = isProviderGroupSwitchHoldLive(state);
    state.providerGroupSwitchHold = null;
    if (live && hold.recovery.kind === 'active-turn' && this.providerGroupOnlyDirectInputs.has(hold.recovery.item)) {
      state.usageLimitWait = null;
      state.recovery = null;
      this.scheduleDrainAfterExternalTurnSettles(sessionId, 'direct-input-group-declined');
    }
    if (live) this.emit(sessionId);
    return live;
  }

  armUsageLimitWait(sessionId: string, token: number, resumeAt: number): boolean {
    const state = this.states.get(sessionId);
    if (!state || state.activeTurn !== null || !isUsageLimitCandidateCurrent(state, token)) {
      return false;
    }
    const item = state.recovery?.kind === 'active-turn' ? state.recovery.item
      : state.pendingQueue.find(item => item.clientId === (state.recovery?.kind === 'queue-head' ? state.recovery.clientId : undefined));
    if (item && (item.sharedTaskAuthor || this.providerGroupOnlyDirectInputs.has(item))) return false;
    if (!this.isDirectAcpLeadRecoveryCurrent(sessionId, state.recovery!)) return false;
    state.usageLimitWait = { ...state.usageLimitWait!, resumeAt };
    this.emit(sessionId);
    return true;
  }

  leaseUsageLimitRecovery(sessionId: string, token: number): object | null {
    const state = this.states.get(sessionId);
    if (!state || state.activeTurn !== null || !isUsageLimitCandidateCurrent(state, token)) return null;
    return state.recovery;
  }

  leaseTerminalFailureRecovery(sessionId: string): object | null {
    const state = this.states.get(sessionId);
    if (!state || state.activeTurn !== null) return null;
    return this.hasUsageLimitRecovery(sessionId) || isNetworkRecoveryCandidateCurrent(state) ? state.recovery : null;
  }

  isRecoveryLeaseCurrent(sessionId: string, lease: object): boolean {
    const state = this.states.get(sessionId);
    return Boolean(
      state &&
        state.activeTurn === null &&
        state.recovery !== null &&
        state.recovery === lease &&
        state.error !== null &&
        state.autoResumePending === null,
    );
  }

  rearmUsageLimitWait(sessionId: string, lease: object, resumeAt: number | null): number | null {
    const state = this.states.get(sessionId);
    if (!state || !state.recovery || !this.isRecoveryLeaseCurrent(sessionId, lease)) return null;
    const token = ++this.usageLimitWaitSeq;
    state.usageLimitWait = { resumeAt, token, recovery: state.recovery };
    this.emit(sessionId);
    return token;
  }

  isUsageLimitWaitCurrent(sessionId: string, token: number): boolean {
    const state = this.states.get(sessionId);
    return Boolean(state?.recovery && isUsageLimitWaitLive(state, token) &&
      this.isDirectAcpLeadRecoveryCurrent(sessionId, state.recovery));
  }

  hasUsageLimitRecovery(sessionId: string, token?: number): boolean {
    const state = this.states.get(sessionId);
    return Boolean(state?.recovery && this.accountLimitRecoveries.has(state.recovery) && isUsageLimitCandidateCurrent(state, token));
  }

  getRecoveryClientIdForFailureFallback(sessionId: string): string | undefined {
    const recovery = this.states.get(sessionId)?.recovery;
    if (recovery?.kind === 'queue-head') return recovery.clientId;
    if (recovery && (this.undispatchedActiveTurnRecoveries.has(recovery) ||
      this.restoredUsageLimitRecoveries.has(recovery))) return recovery.item.clientId;
  }

  getRecoveryFailureKind(sessionId: string): ChildTaskTerminalFailureKind | null {
    const state = this.states.get(sessionId);
    if (!state?.recovery || state.error === null) return null;
    const kind = this.childTaskRecoveryFailureKinds.get(state.recovery);
    return kind === undefined ? classifyChildTaskTerminalFailure({ message: state.error, reason: state.errorReason }) : kind;
  }

  snapshotUsageLimitRecovery(sessionId: string, token: number): UsageLimitRecoverySnapshot | null {
    const state = this.states.get(sessionId);
    if (!state || !isUsageLimitCandidateCurrent(state, token) || !state.error || !state.recovery) return null;
    const recovery = state.recovery;
    const item = recovery.kind === 'active-turn' ? recovery.item
      : state.pendingQueue.find(item => item.clientId === recovery.clientId);
    const batch = recovery.kind === 'active-turn' ? this.persistedBatchFollowers.get(recovery.item) : undefined;
    const childTaskFailureKind = this.childTaskRecoveryFailureKinds.get(recovery);
    return item && !item.sharedTaskAuthor
      ? { kind: state.recovery.kind, item: sanitizeQueuedMessageForPersistence({ ...item,
        origin: item.origin ?? this.quotaScheduleOrigins.get(item) }), error: state.error,
        ...(childTaskFailureKind !== undefined ? { childTaskFailureKind } : {}),
        ...(batch?.followers.length ? { batch: { source: batch.source,
          followers: batch.followers.map(member => sanitizeQueuedMessageForPersistence(member)) } } : {}) } : null;
  }

  restoreUsageLimitRecovery(sessionId: string, snapshot: UsageLimitRecoverySnapshot, generation: number): number | null {
    const state = this.getState(sessionId);
    if (state.orcaReportsStopped === true || state.generation !== generation || state.activeTurn || state.recovery || state.error || this.isExecutionPaused(sessionId) ||
      state.pendingQueue.some(item => item.clientId !== snapshot.item.clientId)) return null;
    const queued = snapshot.kind === 'queue-head'
      ? state.pendingQueue.find(item => item.clientId === snapshot.item.clientId) : undefined;
    const item = { ...sanitizeQueuedMessageForPersistence(queued ?? snapshot.item) };
    if (isSchedulerManagedInput(item)) {
      this.quotaScheduleOrigins.set(item, item.origin!);
      item.origin = undefined;
    }
    if (snapshot.kind === 'queue-head') {
      if (queued) {
        this.preserveCodexAccountReadRetry(queued, item);
        state.pendingQueue[state.pendingQueue.indexOf(queued)] = item;
      } else state.pendingQueue.unshift(item);
      state.recovery = { kind: 'queue-head', clientId: item.clientId };
    } else {
      state.recovery = { kind: 'active-turn', item };
      if (snapshot.batch?.followers.length) {
        this.persistedBatchFollowers.set(item, { source: snapshot.batch.source,
          followers: snapshot.batch.followers.map(member => ({ ...sanitizeQueuedMessageForPersistence(member) })) });
      }
    }
    state.error = snapshot.error;
    const token = ++this.usageLimitWaitSeq;
    state.usageLimitWait = { token, resumeAt: null, recovery: state.recovery };
    this.accountLimitRecoveries.add(state.recovery);
    this.restoredUsageLimitRecoveries.add(state.recovery);
    const failureKind = snapshot.childTaskFailureKind === undefined
      ? classifyChildTaskTerminalFailure({ message: snapshot.error, usageLimit: true })
      : snapshot.childTaskFailureKind;
    this.childTaskRecoveryFailureKinds.set(state.recovery, failureKind);
    this.emit(sessionId);
    return token;
  }

  unloadUsageLimitRecovery(sessionId: string, token: number): void {
    const state = this.states.get(sessionId);
    if (!state || !isUsageLimitCandidateCurrent(state, token)) return;
    state.usageLimitWait = null;
    state.networkRecoveryWait = null;
    state.recovery = null;
    state.error = null;
    this.emit(sessionId);
  }

  cancelUsageLimitWaitIfPresent(sessionId: string, token?: number): void {
    const state = this.states.get(sessionId);
    if (state && cancelSessionUsageWait(state, token)) this.emit(sessionId);
  }

  cancelUsageLimitWait(sessionId: string, token?: number): AgentInputProjection {
    this.cancelUsageLimitWaitIfPresent(sessionId, token);
    return this.getProjection(sessionId);
  }

  promoteUsageLimitCandidateToNetworkRecovery(sessionId: string, usageToken: number): number | null {
    const state = this.states.get(sessionId);
    if (
      !state ||
      state.activeTurn !== null ||
      !state.recovery ||
      !isUsageLimitCandidateCurrent(state, usageToken) ||
      state.usageLimitWait?.resumeAt !== null
    ) {
      return null;
    }
    const item = state.recovery.kind === 'active-turn'
      ? state.recovery.item
      : state.pendingQueue.find(
          (queued) => queued.clientId === (state.recovery?.kind === 'queue-head' ? state.recovery.clientId : undefined),
        );
    if (item?.sharedTaskAuthor) return null;
    state.usageLimitWait = null;
    const token = ++this.networkRecoveryWaitSeq;
    state.networkRecoveryWait = {
      expiresAt: null,
      reason: null,
      token,
      recovery: state.recovery,
    };
    return token;
  }

  armNetworkRecoveryWait(
    sessionId: string,
    token: number,
    expiresAt: number,
    reason: AgentInputNetworkRecoveryReason,
  ): boolean {
    const state = this.states.get(sessionId);
    if (!state || state.activeTurn !== null || !isNetworkRecoveryCandidateCurrent(state, token)) {
      return false;
    }
    const item = state.recovery?.kind === 'active-turn'
      ? state.recovery.item
      : state.pendingQueue.find(
          (queued) => queued.clientId === (state.recovery?.kind === 'queue-head' ? state.recovery.clientId : undefined),
        );
    if (item?.sharedTaskAuthor) return false;
    state.networkRecoveryWait = { ...state.networkRecoveryWait!, expiresAt, reason };
    this.emit(sessionId);
    return true;
  }

  isNetworkRecoveryWaitCurrent(sessionId: string, token: number): boolean {
    const state = this.states.get(sessionId);
    return state ? isNetworkRecoveryWaitLive(state, token) : false;
  }

  hasNetworkRecoveryCandidate(sessionId: string, token?: number): boolean {
    const state = this.states.get(sessionId);
    return state ? isNetworkRecoveryCandidateCurrent(state, token) : false;
  }

  hasNetworkRecoveryWait(sessionId: string, token?: number): boolean {
    const state = this.states.get(sessionId);
    return state ? isNetworkRecoveryWaitLive(state, token) : false;
  }

  isEndedRemoteRunWait(sessionId: string, token?: number): boolean {
    const state = this.states.get(sessionId);
    return Boolean(state?.errorReason === REMOTE_RUN_ENDED_REASON && isNetworkRecoveryCandidateCurrent(state, token));
  }

  snapshotNetworkRecovery(sessionId: string, token: number): NetworkRecoverySnapshot | null {
    const state = this.states.get(sessionId);
    if (!state || !isNetworkRecoveryCandidateCurrent(state, token) || !state.error) {
      return null;
    }
    return this.buildNetworkRecoverySnapshot(state, state.error, state.errorReason);
  }

  private buildNetworkRecoverySnapshot(
    state: SessionInputState,
    error: string,
    errorReason: string | null,
  ): NetworkRecoverySnapshot | null {
    const recovery = state.recovery;
    if (!recovery) return null;
    const item = recovery.kind === 'active-turn'
      ? recovery.item
      : state.pendingQueue.find((queued) => queued.clientId === recovery.clientId);
    const batch = recovery.kind === 'active-turn'
      ? this.persistedBatchFollowers.get(recovery.item)
      : undefined;
    const childTaskFailureKind = this.childTaskRecoveryFailureKinds.get(recovery);
    return item && !item.sharedTaskAuthor
      ? {
          kind: recovery.kind,
          item: sanitizeQueuedMessageForPersistence({
            ...item,
            origin: item.origin ?? this.quotaScheduleOrigins.get(item),
          }),
          error,
          ...(this.undispatchedQueueHeadRecoveries.has(recovery) ? { undispatchedQueueHead: true as const } : {}),
          ...(this.undeliveredActiveTurnRecoveries.has(recovery) ? { undeliveredActiveTurn: true as const } : {}),
          ...(childTaskFailureKind !== undefined ? { childTaskFailureKind } : {}),
          ...(state.networkRecoveryWait?.sleepHeld ? { sleepHeld: true } : {}),
          ...(errorReason ? { errorReason } : {}),
          ...(batch?.followers.length
            ? {
                batch: {
                  source: batch.source,
                  followers: batch.followers.map((member) =>
                    sanitizeQueuedMessageForPersistence(member),
                  ),
                },
              }
            : {}),
        }
      : null;
  }

  restoreNetworkRecovery(
    sessionId: string,
    snapshot: NetworkRecoverySnapshot,
    generation: number,
  ): number | null {
    const state = this.getState(sessionId);
    if (
      state.orcaReportsStopped === true ||
      state.generation !== generation ||
      state.activeTurn ||
      state.recovery ||
      state.error ||
      this.isExecutionPaused(sessionId) ||
      state.pendingQueue.some((queued) =>
        queued.clientId !== snapshot.item.clientId &&
        !(state.queuePausedByRestore && this.restoredQueueItems.has(queued)))
    ) {
      return null;
    }
    const queued = snapshot.kind === 'queue-head'
      ? state.pendingQueue.find((item) => item.clientId === snapshot.item.clientId)
      : undefined;
    const item = { ...sanitizeQueuedMessageForPersistence(queued ?? snapshot.item) };
    if (isSchedulerManagedInput(item)) {
      this.quotaScheduleOrigins.set(item, item.origin!);
      item.origin = undefined;
    }
    if (snapshot.kind === 'queue-head') {
      if (queued) state.pendingQueue.splice(state.pendingQueue.indexOf(queued), 1);
      state.pendingQueue.unshift(item);
      state.recovery = { kind: 'queue-head', clientId: item.clientId };
      if (snapshot.undispatchedQueueHead === true) this.undispatchedQueueHeadRecoveries.add(state.recovery);
    } else {
      state.recovery = { kind: 'active-turn', item };
      if (snapshot.undeliveredActiveTurn === true) this.undeliveredActiveTurnRecoveries.add(state.recovery);
      if (snapshot.batch?.followers.length) {
        this.persistedBatchFollowers.set(item, {
          source: snapshot.batch.source,
          followers: snapshot.batch.followers.map((member) => ({
            ...sanitizeQueuedMessageForPersistence(member),
          })),
        });
      }
    }
    state.error = snapshot.error;
    state.errorReason = snapshot.errorReason ?? null;
    const token = ++this.networkRecoveryWaitSeq;
    state.networkRecoveryWait = { token, expiresAt: null, reason: null, recovery: state.recovery, ...(snapshot.sleepHeld ? { sleepHeld: true } : {}) };
    this.restoredUsageLimitRecoveries.add(state.recovery);
    if (snapshot.childTaskFailureKind !== undefined) {
      this.childTaskRecoveryFailureKinds.set(state.recovery, snapshot.childTaskFailureKind);
    }
    this.emit(sessionId);
    return token;
  }

  unloadNetworkRecovery(sessionId: string, token: number): void {
    const state = this.states.get(sessionId);
    if (!state || !isNetworkRecoveryCandidateCurrent(state, token)) return;
    state.networkRecoveryWait = null;
    state.recovery = null;
    state.error = null;
    this.emit(sessionId);
  }

  restoreStoppedRemoteReadError(sessionId: string, generation: number, error: string): void {
    const state = this.getState(sessionId);
    if (state.generation !== generation || state.lastUserActionAt !== null || state.error || state.recovery
      || state.pendingQueue.length || this.isDispatchBoundaryBusy(sessionId, state)) return;
    state.error = error;
    this.emit(sessionId);
  }

  discardRemoteReadRecovery(sessionId: string, token: number, completedOrError: boolean | string): void {
    const state = this.getState(sessionId);
    if (!isNetworkRecoveryCandidateCurrent(state, token)) return;
    const recovery = state.recovery;
    const discarded = recovery?.kind === 'queue-head'
      ? state.pendingQueue.find((row) => row.clientId === recovery.clientId) : undefined;
    if (discarded) {
      state.pendingQueue.splice(state.pendingQueue.indexOf(discarded), 1);
      this.maybePersistQueueSnapshot(sessionId);
    }
    state.recovery = null;
    state.networkRecoveryWait = null;
    if (typeof completedOrError === 'string') state.error = completedOrError;
    else if (completedOrError) state.error = null;
    this.emit(sessionId);
  }

  cancelNetworkRecoveryWait(sessionId: string, token?: number): AgentInputProjection {
    const state = this.getState(sessionId);
    if (state.networkRecoveryWait && (token === undefined || state.networkRecoveryWait.token === token)) {
      state.networkRecoveryWait = null;
      this.emit(sessionId);
    }
    return this.getProjection(sessionId);
  }

  releaseScheduledNetworkRecovery(sessionId: string, runId: string, retryClientId?: string): void {
    const state = this.getState(sessionId);
    if (this.discardSupersededScheduledAutoResume(sessionId, state, runId, retryClientId)) return;
    const recovery = state.recovery;
    if (recovery?.kind === 'queue-head') {
      if (this.isQueueHeadWaitingRecovery(state)) return;
      const item = state.pendingQueue.find(entry => entry.clientId === recovery.clientId);
      if (item?.origin?.kind === 'scheduler' && item.origin.runId === runId) {
        this.remove(sessionId, item.clientId);
      }
      return;
    }
    if (
      recovery?.kind !== 'active-turn' ||
      recovery.item.origin?.kind !== 'scheduler' ||
      recovery.item.origin.runId !== runId
    ) {
      return;
    }
    this.cancelPreparedAutoResume(sessionId, state);
    if (state.recovery !== recovery) return;
    state.networkRecoveryWait = null;
    state.recovery = { ...recovery, item: { ...recovery.item, origin: undefined } };
    this.emit(sessionId);
  }

  continueAfterNetworkRecovery(
    sessionId: string, token: number, info: AutoResumeInfo,
    scheduledContinuation?: AgentInputQueuedMessage, remoteRun?: RemoteRunResumePin,
  ): Promise<AutoRetryOutcome>;
  continueAfterNetworkRecovery(
    sessionId: string, token: number, info: AutoResumeInfo,
    scheduledContinuation: AgentInputQueuedMessage | undefined, remoteRun: RemoteRunResumePin | undefined,
    canClaim: (() => boolean) | undefined,
  ): Promise<AutoRetryOutcome | 'capacity-wait'>;
  async continueAfterNetworkRecovery(
    sessionId: string,
    token: number,
    info: AutoResumeInfo,
    scheduledContinuation?: AgentInputQueuedMessage,
    remoteRun?: RemoteRunResumePin,
    canClaim?: () => boolean,
  ): Promise<AutoRetryOutcome | 'capacity-wait'> {
    let deferred = false;
    const { outcome } = await this.performRetryLastError(sessionId, {
      networkRecoveryWait: {
        token, info, scheduledContinuation, remoteRun,
        canClaim: canClaim && (() => {
          deferred = !canClaim();
          return !deferred;
        }),
      },
    });
    return deferred ? 'capacity-wait' : outcome;
  }

  listPendingAutoResumeSnapshots(): Array<{
    sessionId: string;
    snapshot: NetworkRecoverySnapshot;
  }> {
    const result: Array<{
      sessionId: string;
      snapshot: NetworkRecoverySnapshot;
    }> = [];
    for (const [sessionId, state] of this.states) {
      if (state.activeTurn !== null || !state.recovery) continue;
      if (state.recovery.kind === 'active-turn' && this.providerGroupOnlyDirectInputs.has(state.recovery.item)) continue;
      const inShortBackoff = state.autoResumePending !== null;
      const inGroupHold = isProviderGroupSwitchHoldLive(state);
      if (!inShortBackoff && !inGroupHold) continue;
      if (isUsageLimitWaitLive(state) || isNetworkRecoveryWaitLive(state)) continue;
      const errorText =
        state.autoResumePending?.error ??
        state.providerGroupSwitchHold?.info.error ??
        state.error ??
        '';
      if (!errorText) continue;
      const snapshot = this.buildNetworkRecoverySnapshot(
        state, errorText, state.autoResumePending?.reason ?? state.errorReason,
      );
      if (snapshot) result.push({ sessionId, snapshot });
    }
    return result;
  }

  private readonly consumedLiveQuotaRejections = new WeakSet<SharedLiveQuotaRejection>();

  async runLiveQuotaRetry<T>(
    sessionId: string,
    clientId: string,
    rejection: SharedLiveQuotaRejection,
    signal: AbortSignal,
    retry: () => Promise<T>,
  ): Promise<T> {
    const active = this.states.get(sessionId)?.activeTurn;
    const ownsInput = active?.item?.clientId === clientId && active.liveQuotaSendPending;
    if (!ownsInput || this.isSharedReconnectPending(sessionId) || this.consumedLiveQuotaRejections.has(rejection)) {
      throw rejection.error;
    }
    signal.throwIfAborted();
    this.consumedLiveQuotaRejections.add(rejection);
    this.markSharedReconnectPending(sessionId, clientId);
    try {
      return await handOffSendToSessionLock(sessionId, retry, signal);
    } finally {
      this.clearSharedReconnectPending(sessionId, clientId);
    }
  }

  cancelLiveQuotaRecovery(sessionId: string): void {
    const active = this.states.get(sessionId)?.activeTurn;
    if (active?.liveQuotaSendPending) active.reconnectRecovery?.abort();
  }

  cancelProviderGroupRecovery(sessionId: string): AgentInputProjection {
    this.cancelLiveQuotaRecovery(sessionId);
    this.cancelUsageLimitWait(sessionId);
    const state = this.getState(sessionId);
    const restore = (item: AgentInputQueuedMessage | null | undefined): boolean => {
      if (!item) return false;
      const pending = this.pendingAutoResumeRecoveries.get(item.clientId);
      if (pending?.recoveryOwner !== 'provider-group'
        || this.settleAutoResumeRecovery(sessionId, item.clientId, pending.attemptToken) === 'missing') return false;
      this.autoResumeDispatchAttempts.delete(item.clientId);
      return true;
    };
    const active = state.activeTurn;
    const options = { allowUnreservedHostSend: true };
    if (active && isActiveTurnBeforeVendorDispatch(active, options) && restore(active.item)) {
      this.cancelPreSendActiveTurn(sessionId, state, false, options);
      this.emit(sessionId);
      this.scheduleDrain(sessionId, 'provider-group-recovery-cancelled');
    }
    for (const item of [...state.pendingQueue]) {
      if (restore(item)) this.remove(sessionId, item.clientId);
    }
    this.revokeOwnerManualCompanionFailover(state);
    return this.getProjection(sessionId);
  }

  releaseScheduledUsageLimitRecovery(sessionId: string, runId: string, retryClientId?: string): void {
    const state = this.getState(sessionId);
    if (this.discardSupersededScheduledAutoResume(sessionId, state, runId, retryClientId)) return;
    const recovery = state.recovery;
    if (recovery?.kind !== 'active-turn' || recovery.item.origin?.kind !== 'scheduler' ||
      recovery.item.origin.runId !== runId) return;
    this.cancelPreparedAutoResume(sessionId, state);
    if (state.recovery !== recovery) return;
    state.usageLimitWait = null;
    state.recovery = { ...recovery, item: { ...recovery.item, origin: undefined } };
    this.emit(sessionId);
  }

  private discardSupersededScheduledAutoResume(
    sessionId: string,
    state: SessionInputState,
    runId: string,
    retryClientId?: string,
  ): boolean {
    if (!retryClientId) return false;
    const origin = this.pendingAutoResumeRecoveries.get(retryClientId)?.recovery.item.origin;
    if (origin?.kind !== 'scheduler' || origin.runId !== runId ||
      this.settleAutoResumeRecovery(sessionId, retryClientId, null) !== 'superseded') return false;
    const active = state.activeTurn;
    if (active?.item?.clientId === retryClientId && isActiveTurnBeforeVendorDispatch(active)) {
      this.cancelPreSendActiveTurn(sessionId, state, false);
      this.emit(sessionId);
      this.scheduleDrain(sessionId, 'auto-resume-cancelled');
    } else {
      const queued = state.pendingQueue.find(item => item.clientId === retryClientId);
      if (queued) {
        this.discardReplayFollowers(sessionId, queued);
        this.remove(sessionId, retryClientId);
      }
    }
    return true;
  }

  async continueAfterUsageLimitReset(
    sessionId: string,
    token: number,
    info: AutoResumeInfo,
  ): Promise<AutoRetryOutcome> {
    const { outcome } = await this.performRetryLastError(sessionId, {
      usageLimitWait: { token, info, recoveryOwner: 'quota-reset' },
    });
    return outcome;
  }

  async continueAfterProviderGroupRecovery(
    sessionId: string,
    token: number,
    info: AutoResumeInfo,
    accountRecovery?: { forceContinuationOnly?: boolean; beforeDispatch?: () => Promise<void> },
  ): Promise<AutoRetryOutcome> {
    const { outcome } = await this.performRetryLastError(sessionId, {
      usageLimitWait: { token, info, recoveryOwner: 'provider-group' },
      forceContinuationOnly: accountRecovery?.forceContinuationOnly,
      beforeRecoveryDispatch: accountRecovery?.beforeDispatch,
    });
    return outcome;
  }

  private pendingStartupAdmissionInput(state: SessionInputState): AgentInputQueuedMessage | undefined {
    const recovery = state.recovery;
    if (!isStartupTakeoverReason(state.autoResumePending?.reason)
      || recovery?.kind !== 'queue-head') return undefined;
    return state.pendingQueue.find(item => item.clientId === recovery.clientId);
  }

  abandonAutoResume(sessionId: string, message?: string, attemptToken?: number, persistId?: string, errorInstanceId?: string): void {
    const state = this.getState(sessionId);
    if (attemptToken !== undefined && state.autoResumeAttemptToken !== attemptToken) {
      return;
    }
    if (attemptToken === undefined || state.remoteStartupLease?.attemptToken === attemptToken) {
      this.cancelRemoteStartupLease(state);
    }
    const startupAdmissionInput = this.pendingStartupAdmissionInput(state);
    const hadPendingTakeover = state.autoResumePending !== null;
    state.autoResumePending = null;
    state.autoResumeAttemptToken = null;
    const cancelledPrepared = this.cancelPreparedAutoResume(sessionId, state);
    const surfacedMessage = Boolean(message && state.recovery);
    if (surfacedMessage) {
      state.error = message ?? null;
      clearErrorProjectionSignals(state);
      state.errorInstanceId = errorInstanceId;
      if (state.recovery && this.reconnectRecoveries.has(state.recovery)) state.errorReason = 'codex_reconnect_stalled';
      else if (state.recovery && this.safetyRefusalRecoveries.has(state.recovery)) state.errorReason = PROVIDER_SAFETY_REFUSAL_REASON;
    }
    const canBindPersistId = Boolean(
      persistId &&
      state.error &&
      (!message ||
        state.error === message ||
        redactSensitiveText(state.error) === redactSensitiveText(message)),
    );
    if (startupAdmissionInput) {
      this.notifyRejectedUserTurn(sessionId, startupAdmissionInput);
      this.notifyUndispatchedInputFailure(sessionId, startupAdmissionInput, state, 'queue-head');
    }
    if (
      state.activeTurn === null &&
      state.recovery?.kind === 'active-turn' &&
      isSchedulerManagedInput(state.recovery.item)
    ) {
      this.setActiveTurnRecovery(state, state.recovery.item, { persistedFailure: true });
      if (canBindPersistId) {
        state.errorPersistBinding = { message: state.error!, persistId: persistId! };
      }
      this.markPendingExternalTerminalDone(sessionId, state);
      this.emit(sessionId);
      this.scheduleDrainAfterExternalTurnSettles(sessionId, 'scheduler-auto-resume-abandoned');
      return;
    }
    const boundPersistId = Boolean(
      canBindPersistId &&
      (state.errorPersistBinding?.persistId !== persistId ||
        state.errorPersistBinding?.message !== state.error),
    );
    if (boundPersistId) {
      state.errorPersistBinding = { message: state.error!, persistId: persistId! };
    }
    if (!cancelledPrepared && (hadPendingTakeover || surfacedMessage || boundPersistId)) this.emit(sessionId);
  }

  private notifyUndispatchedUserTurn(
    sessionId: string,
    item: AgentInputQueuedMessage,
    disposition: 'cancelled' | 'failed',
    error?: string,
    confirmedNotDispatched?: true,
  ): void {
    try {
      if (confirmedNotDispatched) this.deps.onRecordedDispatchRejected?.(item);
      if (error === undefined) this.deps.onUndispatchedUserTurn?.(sessionId, item, disposition);
      else this.deps.onUndispatchedUserTurn?.(sessionId, item, disposition, error);
    } catch (err) {
      log.warn('onUndispatchedUserTurn failed', {
        sessionId,
        clientId: item.clientId,
        error: errorMessage(err),
      });
    }
  }

  private notifyUserMessagePersisted(sessionId: string, item: AgentInputQueuedMessage): void {
    try {
      this.deps.onUserMessagePersisted?.(sessionId, item);
    } catch (err) {
      log.warn('onUserMessagePersisted failed', {
        sessionId,
        clientId: item.clientId,
        error: errorMessage(err),
      });
    }
  }

  private notifyUserMessageQueryable(sessionId: string, item: AgentInputQueuedMessage): void {
    try {
      this.deps.onUserMessageQueryable?.(sessionId, item);
    } catch (err) {
      log.warn('onUserMessageQueryable failed', {
        sessionId,
        clientId: item.clientId,
        error: errorMessage(err),
      });
    }
  }

  private notifyUserMessagePersisting(sessionId: string, item: AgentInputQueuedMessage): void {
    try {
      this.deps.onUserMessagePersisting?.(sessionId, item);
    } catch (err) {
      log.warn('onUserMessagePersisting failed', {
        sessionId,
        clientId: item.clientId,
        error: errorMessage(err),
      });
    }
  }

  private notifyUserMessagePersistenceFailed(
    sessionId: string,
    item: AgentInputQueuedMessage,
    opts: { retainForRetry: boolean },
  ): void {
    try {
      this.deps.onUserMessagePersistenceFailed?.(sessionId, item, opts);
    } catch (err) {
      log.warn('onUserMessagePersistenceFailed failed', {
        sessionId,
        clientId: item.clientId,
        error: errorMessage(err),
      });
    }
  }

  private notifyRejectedUserTurn(sessionId: string, item: AgentInputQueuedMessage): void {
    try {
      this.deps.onRejectedUserTurn?.(sessionId, item);
    } catch (err) {
      log.warn('onRejectedUserTurn failed', {
        sessionId,
        clientId: item.clientId,
        error: errorMessage(err),
      });
    }
  }

  private notifyUndispatchedInputFailure(
    sessionId: string,
    item: AgentInputQueuedMessage,
    state: SessionInputState,
    location: UndispatchedInputFailureLocation,
  ): void {
    if (location === 'queue-head') {
      if (state.recovery?.kind !== 'queue-head' || state.recovery.clientId !== item.clientId) return;
      if (!this.drainRowAtFront(sessionId, state, item.clientId)) return;
      if (state.queuePaused || this.isQueueHeadWaitingRecovery(state)) return;
    } else {
      if (state.recovery?.kind !== 'active-turn' || state.recovery.item.clientId !== item.clientId) return;
      if (this.isQueueHeadWaitingRecovery(state)) return;
    }
    const error = state.error?.trim();
    if (!error) return;
    try {
      this.deps.onUndispatchedInputFailure?.(sessionId, item, error, location);
    } catch (err) {
      log.warn('onUndispatchedInputFailure failed', {
        sessionId,
        clientId: item.clientId,
        error: errorMessage(err),
      });
    }
  }

  private notifyUnconfirmedAutoResumeTurn(
    sessionId: string,
    item: AgentInputQueuedMessage,
  ): void {
    try {
      this.deps.onUnconfirmedAutoResumeTurn?.(sessionId, item);
    } catch (err) {
      log.warn('onUnconfirmedAutoResumeTurn failed', {
        sessionId,
        clientId: item.clientId,
        error: errorMessage(err),
      });
    }
  }

  private persistTerminalSendError(sessionId: string, message: string, attemptToken?: number): void {
    if (!message.trim()) return;
    try {
      const state = this.states.get(sessionId);
      const receipt =
        state?.errorReason === ACP_ACTION_REQUIRED_REASON
          ? this.deps.persistTerminalSendError?.(sessionId, message, attemptToken, state.actionRequired ?? {})
          : state && this.hasUnknownOutcome(state)
          ? this.deps.persistTerminalSendError?.(sessionId, message, attemptToken, undefined, TURN_OUTCOME_UNKNOWN_REASON)
          : attemptToken === undefined
          ? this.deps.persistTerminalSendError?.(sessionId, message)
          : this.deps.persistTerminalSendError?.(sessionId, message, attemptToken);
      if (typeof receipt === 'string') {
        this.bindErrorPersistId(sessionId, receipt, message);
      } else if (receipt && state?.error === message && this.states.get(sessionId) === state) {
        state.errorInstanceId = receipt.errorInstanceId;
        this.bindErrorPersistId(sessionId, receipt.persistId, message);
      }
    } catch (err) {
      log.warn('persistTerminalSendError failed', {
        sessionId,
        error: errorMessage(err),
      });
    }
  }

  private notifyPersistedSendRejected(
    sessionId: string, message: string, item?: AgentInputQueuedMessage, recovering = false,
  ): void {
    try {
      this.deps.onPersistedSendRejected?.(sessionId, message, item, recovering);
    } catch (err) {
      log.warn('onPersistedSendRejected failed', {
        sessionId,
        error: errorMessage(err),
      });
    }
  }

  private isTurnGenerationCurrent(sessionId: string, active: ActiveTurn): boolean {
    return this.getState(sessionId).generation === active.generation;
  }

  private isActiveTurnCurrent(sessionId: string, active: ActiveTurn): boolean {
    const state = this.getState(sessionId);
    return state.generation === active.generation && state.activeTurn === active;
  }

  private async persistAcceptedUserMessage(
    sessionId: string,
    active: ActiveTurn,
  ): Promise<PersistAcceptedUserMessageResult> {
    const item = active.item;
    if (!item) return 'failed';
    if (!this.isTurnGenerationCurrent(sessionId, active)) return 'stale';
    const sdkSessionId = await this.deps.getSdkSessionId(sessionId).catch(() => undefined);
    const transcriptParentUuid = this.deps.getLastAssistantTranscriptUuid?.(sessionId);
    if (!this.isTurnGenerationCurrent(sessionId, active)) return 'stale';
    if (
      active.delivery === 'steer' &&
      this.getState(sessionId).retractedSteerUuids.has(active.messageUuid)
    ) {
      active.persisting = false;
      this.settlePendingTerminalEventAfterPersist(sessionId, active);
      return 'stale';
    }
    this.notifyUserMessagePersisting(sessionId, item);
    try {
      const createUserMessage = this.deps.createUserMessage;
      await createUserMessage(
        sessionId,
        {
          clientId: item.clientId,
          role: 'user',
          content: item.persistedContent,
          agentMeta: {
            uuid: active.messageUuid,
            ...(item.sharedTaskAuthor ? { sharedTaskAuthor: item.sharedTaskAuthor } : {}),
            ...(item.feishuGuestScope ? { feishuGuestScope: item.feishuGuestScope } : {}),
            ...(item.peerInbox ? { peerInbox: item.peerInbox } : {}),
            ...(item.channelGuestInput ? { channelGuestInput: true } : {}),
            ...(item.voiceDictation === true && this.voiceDictationNoteAppliedItems.has(item)
              ? { voiceDictation: true }
              : {}),
            ...(item.sourceDevice ? { sourceDevice: item.sourceDevice } : {}),
            ...(item.sourcePlugin ? { sourcePlugin: item.sourcePlugin } : {}),
            ...(item.autoReviewUserText !== undefined ? { autoReviewUserText: item.autoReviewUserText } : {}),
            ...(item.origin ? { origin: item.origin } : {}),
            sdkSessionId,
            delivery: active.delivery,
            ...(transcriptParentUuid ? { transcriptParentUuid } : {}),
          } as never,
        },
        {
          shouldBroadcast: () =>
            this.isTurnGenerationCurrent(sessionId, active) && !active.unpersistedStoppedSettled,
          expectedClearBoundaryMs: active.clearBoundaryMs,
        },
      );
      this.notifyUserMessagePersisted(sessionId, item);
      const current = this.getState(sessionId);
      if (
        active.delivery === 'steer' &&
        current.retractedSteerUuids.has(active.messageUuid)
      ) {
        try {
          await this.deps.rewindPersistedUserMessageAfterClear?.(sessionId, item.clientId, {
            discard: true,
            keepSessionMediaRefs: true,
          });
          if (this.states.get(sessionId) === current) this.emit(sessionId);
        } catch (err) {
          log.warn('rewind retracted unconsumed steer after persist failed', {
            sessionId,
            clientId: item.clientId,
            error: errorMessage(err),
          });
        }
        active.persisting = false;
        this.settlePendingTerminalEventAfterPersist(sessionId, active);
        return 'stale';
      }
      if (
        current.clearBoundaryMs !== active.clearBoundaryMs ||
        current.generation !== active.generation
      ) {
        try {
          await this.deps.rewindPersistedUserMessageAfterClear?.(sessionId, item.clientId);
        } catch (err) {
          log.warn('rewind stale user row after clear failed', {
            sessionId,
            clientId: item.clientId,
            error: errorMessage(err),
          });
        }
      }
      if (!this.isTurnGenerationCurrent(sessionId, active)) return 'stale';
      active.persisted = true;
      active.persisting = false;
      this.notifyUserMessageQueryable(sessionId, item);
      this.maybePersistQueueSnapshot(sessionId);
      this.settlePendingTerminalEventAfterPersist(sessionId, active);
    } catch (err) {
      this.notifyUserMessagePersistenceFailed(sessionId, item, {
        retainForRetry: false,
      });
      if (!this.isTurnGenerationCurrent(sessionId, active)) return 'stale';
      const state = this.getState(sessionId);
      if (active.workerRecoverySource && !this.isActiveTurnCurrent(sessionId, active)) {
        active.persisting = false;
        const recovery = this.hasMatchingWorkerRecovery(state, active.workerRecoverySource);
        state.detachedSteerPersistenceError = {
          message: `Failed to persist user message: ${errorMessage(err)}`,
          recoveryClientId: recovery ? active.workerRecoverySource.item.clientId : undefined,
        };
        if (!recovery) this.emit(sessionId);
        log.error('persist accepted Worker steer failed after turn settled', {
          sessionId, clientId: item.clientId, error: errorMessage(err),
        });
        return 'failed';
      }
      state.error = `Failed to persist user message: ${errorMessage(err)}`;
      if (active.workerRecoverySource) active.workerSteerPersistenceError = state.error;
      clearErrorProjectionSignals(state);
      state.stickyError = state.error;
      state.recovery = null;
      active.persisting = false;
      const terminalEvent = active.pendingTerminalEvent;
      const releasedTerminalBoundary = Boolean(
        terminalEvent && this.isActiveTurnCurrent(sessionId, active),
      );
      if (releasedTerminalBoundary) {
        this.discardDeferredResumableCandidate(sessionId, active);
        active.pendingTerminalEvent = null;
        state.activeTurn = null;
      }
      this.emit(sessionId);
      if (releasedTerminalBoundary)
        this.scheduleDrain(sessionId, 'failed-persist-after-deferred-terminal');
      log.error('persist accepted user message failed', {
        sessionId,
        clientId: item.clientId,
        delivery: active.delivery,
        error: errorMessage(err),
      });
      return 'failed';
    }
    return 'persisted';
  }

  private settlePendingTerminalEventAfterPersist(sessionId: string, active: ActiveTurn): void {
    let terminalEvent = active.pendingTerminalEvent;
    if (!terminalEvent || !this.isActiveTurnCurrent(sessionId, active)) return;
    if (terminalEvent.type === 'done') {
      const deferredError = this.boundObservedTerminalError(sessionId, active);
      if (deferredError) {
        terminalEvent = {
          type: 'error',
          message: deferredError.message,
          signals: deferredError.signals,
        };
      } else {
        const observed = this.readObservedCurrentTurnTerminal(sessionId);
        if (
          observed?.kind === 'error' &&
          !this.observedMatchesBoundActiveTurn(active, observed)
        ) {
          log.warn(
            'ignored deferred turn-done while leftover activeTurn does not match observed error',
            {
              sessionId,
              clientId: active.item?.clientId ?? null,
              boundGeneration: active.vendorTurnGeneration ?? null,
              observedGeneration: observed.generation ?? null,
            },
          );
          active.pendingTerminalEvent = null;
          this.emit(sessionId);
          return;
        }
        if (this.consumeSuppressedObservedError(sessionId, observed)) {
        }
      }
    }
    active.pendingTerminalEvent = null;
    const state = this.getState(sessionId);
    state.activeTurn = null;
    state.stickyError = null;
    if (terminalEvent.type === 'error') {
      const deferredPersistSuppressed = terminalEvent.resumableCandidate === true;
      const schedulerItem = active.item && isSchedulerManagedInput(active.item);
      const scheduledQuota = isScheduledQuotaRecovery(active.item, terminalEvent.message, terminalEvent.signals);
      const scheduledNetwork = isScheduledNetworkRecovery(active.item, terminalEvent.message, terminalEvent.signals);
      const scheduledRestart = isScheduledRestartRecovery(active.item, terminalEvent.signals);
      setErrorProjectionSignals(state, terminalEvent.signals);
      const outcome = this.setActiveTurnRecovery(state, active.item, {
        allowSchedulerAutoResume:
          Boolean(schedulerItem && deferredPersistSuppressed) ||
          scheduledQuota ||
          scheduledNetwork ||
          scheduledRestart,
        persistedFailure: true,
        failure: { ...terminalEvent.signals, message: terminalEvent.message },
      });
      this.recordAcpTransientFailure(sessionId, active.item, { ...terminalEvent.signals, message: terminalEvent.message }, state.recovery);
      if (state.recovery && isSafetyRefusalTurnFailure(terminalEvent.message, terminalEvent.signals)) {
        this.safetyRefusalRecoveries.add(state.recovery);
      }
      if (outcome === 'dropped-scheduler') {
        state.error = terminalEvent.message ?? state.error;
        if (deferredPersistSuppressed) {
          this.notifyResumableTurnErrorDiscarded(sessionId, {
            surfaceError: true,
            owner: { generation: active.generation, clientId: active.item!.clientId },
          });
        }
        this.markPendingExternalTerminalDone(sessionId, state);
        this.emit(sessionId);
        this.scheduleDrainAfterExternalTurnSettles(sessionId, 'scheduler-prompt-terminal-error');
        return;
      }
      const suppressedByUser = terminalEvent.supersededByUser === true || active.stoppedByUser === true;
      if (outcome === 'kept' && active.item && !suppressedByUser &&
          this.tryHoldTurnForSleep(sessionId, state, active.item, terminalEvent.message, terminalEvent.signals, false,
            terminalEvent.sleepHeld || this.deps.shouldHoldTurnForSleep?.(sessionId, active.item, { ...terminalEvent.signals, message: terminalEvent.message }) === true)) {
        if (deferredPersistSuppressed) {
          this.notifyResumableTurnErrorDiscarded(sessionId, {
            surfaceError: false,
            owner: { generation: active.generation, clientId: active.item.clientId },
          });
        }
        return;
      }
      if (outcome === 'kept' && active.item && !suppressedByUser &&
          this.tryWaitForEndedRemoteRun(sessionId, state, active.item, terminalEvent.message, terminalEvent.signals)) {
        if (deferredPersistSuppressed) {
          this.notifyResumableTurnErrorDiscarded(sessionId, {
            surfaceError: false,
            owner: { generation: active.generation, clientId: active.item.clientId },
          });
        }
        return;
      }
      const previousError = state.error;
      const canRecoverDeferred =
        outcome === 'kept' && Boolean(active.item) && !suppressedByUser;
      const preferProviderGroup =
        canRecoverDeferred
          ? this.isProviderGroupPreferredError(
              sessionId,
              active.item!,
              terminalEvent.message,
              terminalEvent.signals,
            )
          : false;
      let deferredTakeover =
        canRecoverDeferred && !preferProviderGroup
          ? this.notifyResumableTurnError(
              sessionId,
              active.item!,
              terminalEvent.message,
              terminalEvent.signals,
              false,
            )
          : null;
      if (!deferredTakeover && canRecoverDeferred) {
        state.error = terminalEvent.message ?? state.error;
        this.holdForProviderGroupSwitch(
          sessionId, state, active.item!, terminalEvent.message, terminalEvent.signals,
        );
        if (preferProviderGroup && !state.providerGroupSwitchHold) {
          deferredTakeover = this.notifyResumableTurnError(
            sessionId,
            active.item!,
            terminalEvent.message,
            terminalEvent.signals,
            false,
          );
        }
      }
      if (deferredTakeover) {
        state.autoResumePending = deferredTakeover;
        state.autoResumeAttemptToken = deferredTakeover.sessionTotal;
        state.error = null;
        clearErrorProjectionSignals(state);
      } else {
        state.error = terminalEvent.message ?? previousError;
        if (deferredPersistSuppressed) {
          const holdId = this.getProviderGroupSwitchHoldId(sessionId);
          const reconnectHandoff = state.recovery && this.reconnectRecoveries.get(state.recovery);
          this.notifyResumableTurnErrorDiscarded(sessionId, {
            surfaceError: !suppressedByUser,
            owner: { generation: active.generation, clientId: active.item!.clientId },
            ...(reconnectHandoff && reconnectHandoff !== 'accepted' ? { reconnectHandoff } : {}),
            ...(holdId !== null ? { providerGroupSwitchHoldId: holdId } : {}),
          });
        }
        if (
          schedulerItem &&
          !scheduledQuota &&
          !scheduledNetwork &&
          !(scheduledRestart && state.providerGroupSwitchHold)
        ) {
          this.setActiveTurnRecovery(state, active.item, { persistedFailure: true });
          this.markPendingExternalTerminalDone(sessionId, state);
          this.emit(sessionId);
          this.scheduleDrainAfterExternalTurnSettles(sessionId, 'scheduler-prompt-terminal-error');
          return;
        }
      }
      const notifyUsageLimited =
        !deferredTakeover &&
        outcome === 'kept' &&
        active.item &&
        !suppressedByUser;
      this.emit(sessionId);
      if (notifyUsageLimited) {
        this.notifyUsageLimitedTurnError(
          sessionId,
          active.item!,
          terminalEvent.message,
          terminalEvent.signals,
        );
      }
      return;
    }
    state.error = null;
    clearErrorProjectionSignals(state);
    state.recovery = null;
    this.emit(sessionId);
    this.scheduleDrain(sessionId, 'persisted-after-deferred-done');
  }
}
